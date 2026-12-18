// Bot peserta "Lava is Rising" (ALSTORE CUP) untuk stress test plugin AlstoreLava.
//
// Satu proses Node menjalankan beberapa bot (--bots-per-process) supaya 30 bot tetap ringan di laptop.
// Perilaku bot mengikuti fase yang dikirim plugin lewat gamemode:
//   lobby (tanpa boss bar lava) -> diam, hanya menoleh (lobby bisa di world void)
//   ronde (survival + boss bar)  -> lari/sprint-jump keliling zona, gali sumur 1x1 untuk blok, bangun tiang beruntun,
//                                   kejar dan pukul pemain lain sambil strafe, lempar snowball, pearl ke tanah
//                                   tinggi, makan roti, tetap di dalam zona, berhenti sebentar untuk melihat sekitar.
//                                   Tiap bot punya gaya acak (agresif/hati-hati, tinggi tiang) supaya tidak seragam.
//
// Gerak TIDAK memakai pathfinder (A* berat dan membuat 10 bot dalam satu proses patah-patah). Bot dikemudikan
// langsung tiap tick fisika (motorTick): menoleh halus ke tujuan, maju, lompat kalau ada undakan, dan berhenti /
// berbelok kalau di depan ada tembok, jurang, atau lava.
//   SPECTATOR            -> sudah mati / menonton: diam
//
// Ketinggian lava dibaca dari boss bar plugin ("Lava Y=.."); zona dibaca dari paket world border.

const { EventEmitter } = require('events')
EventEmitter.defaultMaxListeners = 50

const fs = require('fs')
const path = require('path')
const mineflayer = require('mineflayer')
const { Vec3 } = require('vec3')

// ==== Args ====
function arg (name, def) {
  const i = process.argv.indexOf('--' + name)
  return i > -1 ? process.argv[i + 1] : def
}

const SERVER_HOST = arg('host', '127.0.0.1')
const SERVER_PORT = parseInt(arg('port', '25565'), 10)
const VERSION = arg('version', '1.21.8')
const PREFIX = arg('prefix', 'LR_')
const BOTS_PER_PROCESS = parseInt(arg('bots-per-process', '10'), 10)
const START_ID = parseInt(arg('start-id', '0'), 10)
const JOIN_DELAY_MS = Math.round(parseFloat(arg('join-delay', '4')) * 1000)
const ENABLE_CHAT = arg('chat', 'false') === 'true'
const DEBUG = process.argv.includes('--debug') // log semua paket saat login/configuration
// Hanya untuk uji lokal tanpa plugin: anggap ronde berjalan dan lava naik 1 blok tiap N detik dari Y awal
const TRACE = process.argv.includes('--trace') // cetak keadaan tiap bot tiap detik (uji lokal)
const SIM_ROUND = arg('sim-round', '') // format "yAwal:detikPerLapis", mis. "60:5"
const JOIN_TIMEOUT_MS = 60000 // belum spawn sekian lama = tertahan, putus lalu coba lagi

// ==== Tuning ====
const TICK_MS = 150 // seberapa sering otak bot mengambil keputusan (gerak dikemudikan tiap tick fisika, 50 ms)
const SAFE_HEIGHT = 3 // di bawah ini = darurat (kaki terlalu dekat lava)
const KEEP_HEIGHT = 6 // tiang terus dinaikkan supaya kaki minimal sekian blok di atas lava
const GATHER_HEIGHT = 9 // masih boleh turun menggali selama kaki lebih dari sekian blok di atas lava
const BORDER_MARGIN = 4 // jarak aman dari tepi zona
const SNOWBALL_RANGE = 24
const SNOWBALL_COOLDOWN_MS = 2500
const RECONNECT_DELAY_MS = 15000

const DIGGABLE = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'podzol', 'rooted_dirt', 'mycelium', 'dirt_path',
  'sand', 'red_sand', 'gravel', 'clay', 'mud', 'snow_block', 'moss_block'
])
const PLACEABLE = new Set([
  'dirt', 'coarse_dirt', 'podzol', 'rooted_dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack',
  'clay', 'mud', 'moss_block', 'snow_block', 'oak_planks', 'spruce_planks', 'birch_planks', 'stone'
])
const SOFT_HEADROOM = new Set([
  'short_grass', 'grass', 'tall_grass', 'fern', 'large_fern', 'snow', 'vine', 'dead_bush',
  'oak_leaves', 'birch_leaves', 'spruce_leaves', 'jungle_leaves', 'acacia_leaves', 'dark_oak_leaves',
  'mangrove_leaves', 'cherry_leaves', 'azalea_leaves', 'flowering_azalea_leaves'
])

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const isSolid = (b) => !!b && b.boundingBox === 'block'
const isLava = (b) => !!b && b.name === 'lava'
const angleDiff = (a, b) => { let d = (a - b) % (Math.PI * 2); if (d > Math.PI) d -= Math.PI * 2; if (d < -Math.PI) d += Math.PI * 2; return d }
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const MOVE_KEYS = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']

class LavaBot {
  constructor (id) {
    this.id = id
    this.username = `${PREFIX}${id}`.slice(0, 16)
    this.stopped = false
    // Gaya bermain acak per bot supaya 30 bot tidak bergerak seragam
    this.style = {
      buildAt: 8 + Math.floor(Math.random() * 16), // mulai membangun tiang setelah punya sekian blok
      keepHeight: 5 + Math.floor(Math.random() * 4), // jarak minimal kaki-lava
      towerTarget: 8 + Math.floor(Math.random() * 8), // tinggi tiang di atas lava yang dikejar saat blok banyak
      aggression: 0.25 + Math.random() * 0.75, // seberapa suka mengejar dan memukul pemain lain
      blockTarget: 48 + Math.floor(Math.random() * 100), // stok blok yang dikejar (lava naik ratusan blok, butuh banyak)
      jumpy: Math.random(), // seberapa sering sprint-jump
      restless: 0.3 + Math.random() * 0.7 // makin tinggi makin jarang berhenti
    }
    this.resetRoundState()
    this.stats = {
      username: this.username,
      connects: 0,
      deaths: 0,
      kicks: [],
      blocksPlaced: 0,
      pillarAttempts: 0,
      pillarErrors: {}, // pesan error -> jumlah, untuk diagnosis kalau tiang gagal
      maxBlocksHeld: 0,
      roundThinks: 0, // berapa kali bot berpikir dalam mode ronde
      blocksDug: 0,
      snowballs: 0,
      hits: 0,
      disconnects: [],
      pearls: 0,
      maxHeightAboveLava: null,
      firstSpawn: null,
      lastSeen: null
    }
  }

  resetRoundState () {
    this.lavaY = null
    this.roundBar = false // boss bar ronde plugin terlihat = kita ada di world arena
    this.border = null // { x, z, size }
    this.busy = false
    this.lastSnowball = 0
    this.lastHit = 0
    this.pvp = false
    this.shaftDepth = 0
    this.nav = null // tujuan gerak yang sedang dikemudikan motorTick
    this.fight = null // { target, until }
    this.peaceUntil = 0
    this.pauseUntil = 0
    this.lobbyAnchor = null
    this.roundStart = 0
    this.gatherAfter = 0
    this.track = { x: 0, z: 0, at: 0, blocked: 0 }
  }

  log (msg) {
    console.log(`[${this.username}] ${msg}`)
  }

  connect () {
    this.stats.connects++
    this.bot = mineflayer.createBot({
      host: SERVER_HOST,
      port: SERVER_PORT,
      username: this.username,
      auth: 'offline',
      version: VERSION,
      viewDistance: 'short',
      hideErrors: true,
      respawn: true,
      checkTimeoutInterval: 120000
    })
    this.bot.setMaxListeners(50)
    this.attach()
  }

  attach () {
    const bot = this.bot
    const client = bot._client
    const t0 = Date.now()
    const since = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`
    let spawned = false

    // Jejak tahap koneksi supaya kelihatan bot tertahan di mana
    client.on('connect', () => this.log(`tersambung TCP (${since()})`))
    client.on('state', (state) => this.log(`tahap -> ${state} (${since()})`))
    if (DEBUG) {
      client.on('packet', (_data, meta) => {
        if (meta.state !== 'play') this.log(`[debug] paket ${meta.state}/${meta.name}`)
      })
    }
    bot.once('login', () => this.log(`login diterima server (${since()})`))
    const joinWatchdog = setTimeout(() => {
      if (spawned || this.stopped) return
      this.log(`TERTAHAN: belum spawn setelah ${JOIN_TIMEOUT_MS / 1000}s, tahap terakhir: ${client.state}. Putus dan coba lagi.`)
      try { client.end('join timeout') } catch {}
    }, JOIN_TIMEOUT_MS)
    bot.once('spawn', () => { spawned = true; clearTimeout(joinWatchdog) })
    bot.once('end', () => clearTimeout(joinWatchdog))

    bot.once('spawn', () => {
      this.log('Successfully spawned')
      if (!this.stats.firstSpawn) this.stats.firstSpawn = Date.now()
      bot.physics.yawSpeed = 5 // kecepatan menoleh (rad/detik): cukup cepat tapi tetap terlihat memutar
      bot.physics.pitchSpeed = 4
      bot.on('physicsTick', () => { try { this.motorTick() } catch {} })
      this.loop()
    })

    bot.on('death', () => {
      this.stats.deaths++
      const p = bot.entity?.position
      this.stats.deathLog = (this.stats.deathLog || []).slice(-9)
      this.stats.deathLog.push({
        at: Date.now(),
        inRound: this.roundBar,
        y: p ? Math.floor(p.y) : null,
        lavaY: this.lavaY,
        blocks: this.countBlocks()
      })
      this.busy = false
      this.nav = null
    })

    // Boss bar plugin: "Lava Y=57 · naik dalam 12 detik", "Lava berhenti di Y=180", "DIJEDA · Lava Y=60"
    const readBar = (bar) => {
      const title = bar && bar.title ? bar.title.toString() : ''
      const m = title.match(/Lava(?: berhenti di)? Y=(-?\d+)/)
      if (m) { this.lavaY = parseInt(m[1], 10); this.roundBar = true } else if (/Lava muncul|Ronde mulai|DIJEDA|Sudden death/.test(title)) {
        this.roundBar = true
        if (!/DIJEDA|Sudden death/.test(title)) this.lavaY = null
      }
    }
    bot.on('bossBarCreated', readBar)
    bot.on('bossBarUpdated', readBar)
    // Plugin menyembunyikan boss bar lava saat pemain keluar dari world arena (mati, ke lobby)
    bot.on('bossBarDeleted', (bar) => {
      const title = bar && bar.title ? bar.title.toString() : ''
      if (/Lava|Ronde mulai|DIJEDA|Sudden death/.test(title)) { this.roundBar = false; this.lavaY = null }
    })

    // World border = zona
    const c = bot._client
    c.on('initialize_world_border', (p) => {
      this.border = { x: p.x, z: p.z, size: Math.min(p.oldDiameter, p.newDiameter) }
    })
    c.on('world_border_center', (p) => {
      this.border = { ...(this.border || { size: 6e7 }), x: p.x, z: p.z }
    })
    c.on('world_border_size', (p) => {
      this.border = { ...(this.border || { x: 0, z: 0 }), size: p.diameter }
    })
    c.on('world_border_lerp_size', (p) => {
      this.border = { ...(this.border || { x: 0, z: 0 }), size: Math.min(p.oldDiameter, p.newDiameter) }
    })
    // 'respawn' juga terkirim saat pindah world (lobby <-> arena); boss bar berikutnya menyalakan roundBar lagi
    bot.on('respawn', () => {
      this.lavaY = null; this.roundBar = false; this.pvp = false; this.shaftDepth = 0
      this.nav = null; this.fight = null; this.lobbyAnchor = null; this.roundStart = 0
      this.groundY = null
    })
    // Kena pukul/snowball: balas atau kabur, seperti refleks pemain
    bot.on('entityHurt', (entity) => { if (entity === bot.entity) this.onHurt() })

    // Posisi dipaksa server (teleport, pindah world, koreksi gerak): pijakan lama tidak berlaku lagi
    bot.on('forcedMove', () => {
      this.lastTeleportAt = Date.now()
      this.groundY = bot.entity ? bot.entity.position.y : null
      this.stats.forcedMoves = (this.stats.forcedMoves || 0) + 1
    })
    // Angka tidak wajar (NaN/tak hingga) di paket gerak membuat server meng-kick
    // "invalid_player_movement": paket seperti itu dibuang dan dicatat.
    const MOVE_PACKETS = new Set(['position', 'position_look', 'look'])
    const rawWrite = client.write.bind(client)
    client.write = (name, params) => {
      if (MOVE_PACKETS.has(name) && params) {
        const bad = ['x', 'y', 'z', 'yaw', 'pitch'].filter(k => k in params && !Number.isFinite(params[k]))
        if (bad.length) {
          this.stats.badMovePackets = (this.stats.badMovePackets || 0) + 1
          if (!this.stats.badMoveSample) this.stats.badMoveSample = { fields: bad, act: this.act, at: Date.now() }
          const e = bot.entity
          if (e) {
            if (![e.velocity.x, e.velocity.y, e.velocity.z].every(Number.isFinite)) e.velocity.set(0, 0, 0)
            if (!Number.isFinite(e.yaw)) e.yaw = 0
            if (!Number.isFinite(e.pitch)) e.pitch = 0
          }
          return
        }
      }
      return rawWrite(name, params)
    }

    bot.on('kicked', (reason) => {
      const text = typeof reason === 'string' ? reason : JSON.stringify(reason)
      const now = Date.now()
      const e = bot.entity
      const lastDeath = (this.stats.deathLog || []).slice(-1)[0]
      const m = text.match(/multiplayer\.disconnect\.([a-z_]+)/)
      this.stats.kicks.push({
        at: now,
        reason: text.slice(0, 300),
        key: m ? m[1] : text.slice(0, 60),
        inRound: this.roundBar,
        roundSec: this.roundStart ? Math.round((now - this.roundStart) / 1000) : null,
        act: this.act || null,
        mode: bot.game?.gameMode || null,
        onGround: e ? e.onGround : null,
        physics: bot.physicsEnabled,
        y: e ? Math.round(e.position.y * 10) / 10 : null,
        msSinceTeleport: this.lastTeleportAt ? now - this.lastTeleportAt : null,
        msSinceDeath: lastDeath ? now - lastDeath.at : null
      })
      this.log(`kicked: ${text.slice(0, 160)}`)
    })
    bot.on('error', (e) => this.log(`error: ${e?.message || e}`))
    bot.on('end', (reason) => {
      if (!this.stopped) {
        this.stats.disconnects = this.stats.disconnects.slice(-9)
        this.stats.disconnects.push({ at: Date.now(), reason: String(reason || '').slice(0, 120), state: client.state, spawned })
      }
      this.writeStats()
      if (this.stopped) return
      this.log(`terputus (${reason || 'tanpa alasan'}, tahap ${client.state}), reconnect dalam ${RECONNECT_DELAY_MS / 1000}s`)
      setTimeout(() => { if (!this.stopped) this.connect() }, RECONNECT_DELAY_MS)
    })
  }

  async loop () {
    const bot = this.bot
    let n = 0
    while (!this.stopped && this.bot === bot && bot.entity) {
      try {
        // Wajib di sini: saat fisika mati, physicsTick berhenti, jadi motorTick tidak bisa menyalakannya lagi
        const loaded = this.chunkLoadedBelow()
        if (loaded && !this.busy) {
          this.busy = true
          try { await this.think() } finally { this.busy = false }
        }
        if (TRACE && Date.now() - (this.lastTrace || 0) > 1000) {
          this.lastTrace = Date.now()
          const p = bot.entity.position
          const nav = this.nav
          this.log(`[trace] ${this.act} pos=${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)} ground=${bot.entity.onGround} blok=${this.countBlocks()} lava=${this.lavaY} nav=${nav ? (nav.entity ? 'entity' : nav.x.toFixed(0) + ',' + nav.z.toFixed(0)) + ' blocked=' + nav.blocked : '-'}`)
        }
        if (++n % 40 === 0) this.writeStats()
      } catch {}
      await sleep(TICK_MS + Math.random() * 60)
    }
  }

  // ==================================================================================================
  // MOTOR: dipanggil tiap tick fisika (50 ms). Mengemudikan bot ke this.nav tanpa pathfinder.
  // ==================================================================================================
  blockAtXYZ (x, y, z) {
    return this.bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)))
  }

  // Periksa sel sejauh `dist` blok di arah (fx, fz): boleh dilewati? perlu lompat? jurang/lava/tembok?
  probe (fx, fz, dist, maxDrop) {
    const p = this.bot.entity.position
    const fy = Math.floor(p.y + 0.2)
    const ax = Math.floor(p.x + fx * dist)
    const az = Math.floor(p.z + fz * dist)
    if (ax === Math.floor(p.x) && az === Math.floor(p.z)) return { ok: true }
    const feet = this.blockAtXYZ(ax, fy, az)
    const head = this.blockAtXYZ(ax, fy + 1, az)
    if (!feet || !head) return { ok: false, why: 'unloaded' }
    if (isLava(feet) || isLava(head)) return { ok: false, why: 'lava' }
    if (isSolid(head)) return { ok: false, why: 'wall' }
    if (isSolid(feet)) {
      if (isSolid(this.blockAtXYZ(ax, fy + 2, az)) || isSolid(this.blockAtXYZ(p.x, fy + 2, p.z))) return { ok: false, why: 'wall' }
      return { ok: true, jump: true }
    }
    for (let d = 1; d <= maxDrop + 1; d++) {
      const b = this.blockAtXYZ(ax, fy - d, az)
      if (!b) return { ok: false, why: 'unloaded' }
      if (isLava(b)) return { ok: false, why: 'lava' }
      if (b.name === 'water' || isSolid(b)) return { ok: true, drop: d - 1 }
    }
    return { ok: false, why: 'cliff' }
  }

  // Chunk di bawah kaki belum dikirim server = world masih termuat (baru join / baru teleport ke arena).
  // Fisika dimatikan sementara supaya bot tidak jatuh menembus chunk kosong ke void.
  // Server meng-kick ("flying") pemain yang diam di udara 4 detik. Jadi kalau bot terhenti di udara
  // (melompat masuk chunk yang belum termuat), ia turun pelan seperti client asli sampai setinggi
  // pijakan terakhirnya, bukan melayang.
  chunkLoadedBelow () {
    const bot = this.bot
    const e = bot.entity
    const loaded = bot.blockAt(e.position.offset(0, -1, 0)) !== null
    if (bot.physicsEnabled !== loaded) {
      bot.physicsEnabled = loaded
      if (!loaded) { bot.clearControlStates(); e.velocity.set(0, 0, 0) }
    }
    if (loaded) {
      if (e.onGround) this.groundY = e.position.y
    } else if (this.groundY != null && e.position.y > this.groundY) {
      const now = Date.now()
      const dt = Math.min(0.3, (now - (this.lastSink || now - 50)) / 1000)
      e.position.y = Math.max(this.groundY, e.position.y - 2 * dt)
      this.stats.sinkTicks = (this.stats.sinkTicks || 0) + 1
    }
    this.lastSink = Date.now()
    return loaded
  }

  stopMotor () {
    this.nav = null
    this.motorOn = false
    this.bot.clearControlStates()
  }

  setNav (x, z, opts = {}) {
    const b = this.border
    if (!opts.noClamp && b && b.size < 1e6) {
      const half = Math.max(0.5, b.size / 2 - BORDER_MARGIN)
      x = Math.max(b.x - half, Math.min(b.x + half, x))
      z = Math.max(b.z - half, Math.min(b.z + half, z))
    }
    this.nav = {
      x,
      z,
      entity: opts.entity || null,
      until: Date.now() + (opts.ms || 5000),
      sprint: !!opts.sprint,
      range: opts.range || 1.2,
      maxDrop: opts.maxDrop ?? 3,
      hop: !!opts.hop,
      bias: 0,
      biasUntil: 0,
      blocked: 0,
      strafe: null,
      strafeUntil: 0
    }
  }

  motorTick () {
    const bot = this.bot
    const e = bot.entity
    if (!e || !this.chunkLoadedBelow()) return
    const nav = this.nav
    if (!nav) {
      if (this.motorOn) {
        this.motorOn = false
        for (const k of MOVE_KEYS) bot.setControlState(k, false)
      }
      return
    }
    this.motorOn = true
    const now = Date.now()
    let tx = nav.x
    let tz = nav.z
    if (nav.entity) {
      if (!nav.entity.isValid || !nav.entity.position) { this.nav = null; return }
      tx = nav.entity.position.x
      tz = nav.entity.position.z
    }
    const dx = tx - e.position.x
    const dz = tz - e.position.z
    const dist = Math.hypot(dx, dz)
    if (now > nav.until || (!nav.entity && dist < nav.range)) { this.nav = null; return }

    // Menoleh bertahap ke arah tujuan (maks ~0.3 rad per tick) supaya belokannya melengkung, tidak patah
    let want = Math.atan2(-dx, -dz)
    if (nav.biasUntil > now) want += nav.bias
    const diff = angleDiff(want, e.yaw)
    const yaw = e.yaw + Math.max(-0.3, Math.min(0.3, diff))
    const pitch = e.pitch + Math.max(-0.15, Math.min(0.15, (nav.entity ? 0 : -0.08) - e.pitch))
    bot.look(yaw, pitch, true).catch(() => {})

    const fx = -Math.sin(yaw)
    const fz = -Math.cos(yaw)
    let forward = Math.abs(diff) < 1.2
    let jump = e.isInWater
    if (nav.entity && dist < nav.range) forward = false // sudah menempel: cukup menghadap lawan

    if (forward) {
      const near = this.probe(fx, fz, 0.8, nav.maxDrop)
      if (!near.ok) {
        forward = false
        if (!(nav.biasUntil > now)) {
          nav.bias = (Math.random() < 0.5 ? 1 : -1) * (Math.PI / 2 + Math.random() * 0.5)
          nav.biasUntil = now + 500 + Math.random() * 500
          if (++nav.blocked > 4) { this.nav = null; this.navFailed = true; return }
        }
      } else if (near.jump && e.onGround) {
        jump = true
      } else if (e.isCollidedHorizontally && e.onGround) {
        jump = true
      }
    }

    const sprint = forward && nav.sprint && bot.food > 6
    // Sprint-jump seperti pemain, hanya kalau 4 blok di depan rata dan aman
    if (sprint && nav.hop && !jump && e.onGround && Math.random() < 0.3 &&
        [1.8, 2.8, 3.8].every(d => { const r = this.probe(fx, fz, d, 1); return r.ok && !r.jump })) {
      jump = true
    }

    const strafe = nav.strafeUntil > now ? nav.strafe : null
    bot.setControlState('forward', forward)
    bot.setControlState('sprint', sprint)
    bot.setControlState('jump', jump)
    bot.setControlState('left', strafe === 'left')
    bot.setControlState('right', strafe === 'right')
    bot.setControlState('back', false)
    bot.setControlState('sneak', false)

    // Tidak maju-maju selama 1 detik = tersangkut: belok, lalu menyerah supaya otak memilih tujuan lain
    const t = this.track
    if (now - t.at > 1000) {
      const moved = Math.hypot(e.position.x - t.x, e.position.z - t.z)
      if (forward && t.wasForward && moved < 0.35) {
        nav.bias = (Math.random() < 0.5 ? 1 : -1) * (Math.PI / 2 + Math.random())
        nav.biasUntil = now + 700
        nav.blocked += 2
        if (nav.blocked > 5) { this.nav = null; this.navFailed = true }
      }
      t.x = e.position.x; t.z = e.position.z; t.at = now; t.wasForward = forward
    }
  }

  // ==================================================================================================
  // OTAK: memilih apa yang dilakukan. Dipanggil tiap ~150-200 ms.
  // ==================================================================================================
  async think () {
    const bot = this.bot
    const now = Date.now()
    this.stats.lastSeen = now
    if (SIM_ROUND) {
      const [y0, sec] = SIM_ROUND.split(':').map(Number)
      if (!this.simStart) this.simStart = now
      this.roundBar = true
      this.lavaY = y0 + Math.floor((now - this.simStart) / (sec * 1000))
      if (now - this.simStart > 8000) this.pvp = true
    }
    const mode = bot.game?.gameMode
    if (mode === 'spectator') { if (this.nav) this.stopMotor(); return }
    // Ronde = survival DAN boss bar lava terlihat. Lobby server bisa juga survival (default game type).
    if (mode !== 'survival' || !this.roundBar) return this.lobbyLife()
    if (!bot.blockAt(bot.entity.position.offset(0, -1, 0))) return // world arena belum termuat

    if (!this.roundStart) {
      this.roundStart = now
      this.lobbyAnchor = null
      this.pauseUntil = now + 300 + Math.random() * 1500 // reaksi tiap orang beda
      this.gatherAfter = now + 2000 + Math.random() * 10000 // sebagian langsung gali, sebagian lari dulu
    }
    this.stats.roundThinks++
    const pos = bot.entity.position
    const held = this.countBlocks()
    if (held > this.stats.maxBlocksHeld) this.stats.maxBlocksHeld = held
    const lavaGap = this.lavaY === null ? Infinity : pos.y - this.lavaY
    if (this.lavaY !== null) {
      const above = Math.floor(lavaGap)
      if (this.stats.maxHeightAboveLava === null || above > this.stats.maxHeightAboveLava) this.stats.maxHeightAboveLava = above
    }
    this.noteItems()
    this.fidget(now)

    // 1. Darurat: lava terlalu dekat
    if (this.inLavaDanger()) {
      if (held > 0 && bot.entity.onGround) return this.pillarBurst(4)
      if (await this.emergencyPearl()) return
      if (!this.nav) this.fleeUphill()
      return
    }

    // 2. Di luar zona: lari kembali ke dalam
    if (this.outsideZone()) {
      const c = this.zoneCenter()
      const r = Math.max(1, Math.min(10, (this.border?.size || 20) / 4))
      if (!this.nav || !this.nav.toZone) {
        this.setNav(c.x + (Math.random() - 0.5) * r, c.z + (Math.random() - 0.5) * r, { sprint: true, ms: 8000, maxDrop: 4, hop: true })
        this.nav.toZone = true
      }
      return
    }

    // 3. Lava mendekat: naikkan tiang beberapa blok sekaligus
    if (held > 0 && lavaGap < this.style.keepHeight) return this.pillarBurst(lavaGap < this.style.keepHeight - 2 ? 4 : 2)

    if (bot.food <= 13) await this.eatIfHungry()

    const onPillar = this.onPillar()

    // 4. Bertarung: kejar, pukul, lempar snowball
    if (this.pvp && await this.combat(onPillar, now)) return

    // 5. Blok sudah banyak dan lava tidak jauh: mulai bangun tiang lebih awal
    if (held >= this.style.buildAt && lavaGap < this.style.towerTarget) return this.pillarBurst(2 + Math.floor(Math.random() * 3))

    // 6. Di dalam sumur galian / masih butuh blok: gali
    const wantBlocks = held < this.style.blockTarget && this.canStillGather()
    if (wantBlocks && !onPillar && (this.shaftDepth > 0 || now > this.gatherAfter)) return this.gatherBlocks(now)
    if (this.inShaft()) {
      if (held > 0) return this.pillarBurst(this.shaftExit()) // keluar dari sumur
      return this.gatherBlocks(now)
    }

    // 7. Di atas tiang: mengawasi sekitar
    if (onPillar) return this.towerIdle(now)

    // 8. Jalan / lari keliling zona, diselingi berhenti sebentar
    if (this.navFailed) { // terkurung (parit, lubang, tebing): naik satu blok seperti pemain, lalu coba lagi
      this.navFailed = false
      if (held > 0 && Math.random() < 0.7) return this.pillarBurst(1)
    }
    if (now < this.pauseUntil) return this.lookAround(now)
    if (!this.nav) this.pickRoam(now)
  }

  // Gerakan kecil yang biasa dilakukan pemain: ayun tangan, ganti slot hotbar
  fidget (now) {
    if (now < (this.nextFidget || 0)) return
    this.nextFidget = now + 2500 + Math.random() * 6000
    const r = Math.random()
    try {
      if (r < 0.35) this.bot.swingArm()
      else if (r < 0.5) this.bot.setQuickBarSlot(Math.floor(Math.random() * 9))
    } catch {}
  }

  async lookAround (now) {
    this.act = 'lihat-sekitar'
    if (now < (this.nextLook || 0)) return
    this.nextLook = now + 500 + Math.random() * 900
    const other = this.nearestPlayer(24)
    try {
      if (other && Math.random() < 0.5) await this.bot.lookAt(other.position.offset(0, 1.6, 0), false)
      else await this.bot.look(this.bot.entity.yaw + (Math.random() - 0.5) * 2.4, (Math.random() - 0.4) * 0.6, false)
    } catch {}
  }

  // ==== Lobby ====
  // Jalan-jalan kecil di sekitar titik awal. Hanya melangkah ke sel yang ada lantainya (maxDrop 0),
  // jadi aman walau lobby berupa pulau di world void.
  async lobbyLife () {
    this.act = 'lobby'
    const bot = this.bot
    const now = Date.now()
    this.shaftDepth = 0
    this.roundStart = 0
    this.fight = null
    if (!this.chunkLoadedBelow()) return
    const p = bot.entity.position
    if (!this.lobbyAnchor || Math.hypot(p.x - this.lobbyAnchor.x, p.z - this.lobbyAnchor.z) > 12) {
      this.lobbyAnchor = { x: p.x, z: p.z }
      this.stopMotor()
      this.pauseUntil = now + 1000 + Math.random() * 4000
    }
    if (this.nav) return
    if (now < this.pauseUntil) {
      if (Math.random() < 0.02) { bot.setControlState('jump', true); setTimeout(() => { try { bot.setControlState('jump', false) } catch {} }, 150) }
      return this.lookAround(now)
    }
    this.pauseUntil = now + 2000 + Math.random() * 7000
    if (Math.random() < 0.3) { try { bot.swingArm() } catch {}; return }
    const a = Math.random() * Math.PI * 2
    const r = 1.5 + Math.random() * 4
    this.setNav(this.lobbyAnchor.x + Math.cos(a) * r, this.lobbyAnchor.z + Math.sin(a) * r, { ms: 3500, maxDrop: 0, noClamp: true })
  }

  noteItems () {
    // PvP aktif setelah item pertama dibagikan (pvp-grace-until-first-item)
    if (this.pvp) return
    const names = this.bot.inventory.items().map(i => i.name)
    if (names.includes('snowball') || names.includes('ender_pearl') || names.includes('bread')) this.pvp = true
  }

  // ==== Lava & tiang ====
  inLavaDanger () {
    const bot = this.bot
    const y = bot.entity.position.y
    if (bot.entity.isInLava) return true
    if (this.lavaY !== null && y < this.lavaY + SAFE_HEIGHT) return true
    if (SIM_ROUND) return false
    const lava = bot.registry.blocksByName.lava?.id
    if (lava === undefined) return false
    const near = bot.findBlock({ matching: lava, maxDistance: 3 })
    return !!(near && near.position.y >= Math.floor(y) - 2)
  }

  canStillGather () {
    if (this.lavaY === null) return true
    return this.bot.entity.position.y > this.lavaY + GATHER_HEIGHT
  }

  countBlocks () {
    return this.bot.inventory.items().filter(i => PLACEABLE.has(i.name)).reduce((a, i) => a + i.count, 0)
  }

  // Berdiri di tiang 1x1: keempat sisi di bawah kaki kosong sedalam 2 blok
  onPillar () {
    const feet = this.bot.entity.position.floored()
    for (const [dx, dz] of SIDES) {
      if (isSolid(this.bot.blockAt(feet.offset(dx, -1, dz))) || isSolid(this.bot.blockAt(feet.offset(dx, -2, dz)))) return false
    }
    return true
  }

  inShaft () {
    const feet = this.bot.entity.position.floored()
    let walls = 0
    for (const [dx, dz] of SIDES) if (isSolid(this.bot.blockAt(feet.offset(dx, 1, dz)))) walls++
    return walls >= 3
  }

  // Naik beberapa blok berturut-turut (lompat-pasang-lompat-pasang) seperti pemain
  async pillarBurst (steps) {
    this.act = 'pillar'
    this.stopMotor()
    for (let i = 0; i < steps; i++) {
      if (!(await this.pillarStep())) break
      if (this.bot.game?.gameMode !== 'survival') break
    }
  }

  async pillarStep () {
    const bot = this.bot
    const item = bot.inventory.items().find(i => PLACEABLE.has(i.name))
    if (!item) return false

    // Kepala terhalang daun/rumput/tanah: bersihkan dulu (penting saat keluar dari sumur galian)
    const head = bot.blockAt(bot.entity.position.offset(0, 2, 0))
    if (isSolid(head)) {
      if (SOFT_HEADROOM.has(head.name) || DIGGABLE.has(head.name)) {
        try { await bot.dig(head, true); this.stats.blocksDug++ } catch { return false }
      } else {
        this.fleeUphill() // tertutup batu: pindah tempat
        return false
      }
    }

    // Di dalam air lompatan tidak cukup tinggi dan blok pasti ditolak server: cari daratan dulu
    if (bot.entity.isInWater) { this.fleeUphill(); return false }
    if (!bot.entity.onGround) { await sleep(120); if (!bot.entity.onGround) return false }
    const feet = bot.entity.position.floored()
    const below = bot.blockAt(feet.offset(0, -1, 0))
    if (!isSolid(below)) return false
    this.stats.pillarAttempts++
    try {
      await this.centerOnBlock(feet)
      await bot.equip(item, 'hand')
      await bot.look(bot.entity.yaw, -Math.PI / 2, true)
      const startY = bot.entity.position.y
      bot.setControlState('jump', true)
      const t0 = Date.now()
      while (bot.entity.position.y < startY + 1.1 && Date.now() - t0 < 900) await sleep(25)
      // Belum cukup tinggi (kepala terbentur, terdorong, tersendat): blok akan menabrak badan sendiri
      // dan ditolak server, jadi langkah ini dilewati saja.
      if (bot.entity.position.y < startY + 1.0) {
        this.stats.pillarJumpFails = (this.stats.pillarJumpFails || 0) + 1
        return false
      }
      await bot.placeBlock(below, new Vec3(0, 1, 0))
      this.stats.blocksPlaced++
      return true
    } catch (e) {
      // placeBlock bisa timeout menunggu konfirmasi walau blok sebenarnya terpasang
      if (isSolid(bot.blockAt(feet))) { this.stats.blocksPlaced++; return true }
      const msg = String(e?.message || e).slice(0, 80)
      this.stats.pillarErrors[msg] = (this.stats.pillarErrors[msg] || 0) + 1
      return false
    } finally {
      bot.setControlState('jump', false)
    }
  }

  async centerOnBlock (feet) {
    const bot = this.bot
    const cx = feet.x + 0.5
    const cz = feet.z + 0.5
    const t0 = Date.now()
    while (Date.now() - t0 < 1000) {
      const p = bot.entity.position
      if (Math.abs(p.x - cx) < 0.2 && Math.abs(p.z - cz) < 0.2) break
      await bot.lookAt(new Vec3(cx, p.y, cz), true)
      bot.setControlState('sneak', true) // jangan sampai jatuh dari tepi
      bot.setControlState('forward', true)
      await sleep(50)
    }
    bot.setControlState('forward', false)
    bot.setControlState('sneak', false)
  }

  async towerIdle (now) {
    this.act = 'di-tiang'
    const bot = this.bot
    if (this.nav) this.stopMotor()
    if (now < (this.nextTowerAct || 0)) return
    this.nextTowerAct = now + 600 + Math.random() * 1800
    const r = Math.random()
    // Sesekali pindah ke tanah/tiang lebih tinggi dengan pearl
    if (r < 0.03 && this.lavaY !== null) {
      const hg = this.findHighGround(24)
      if (hg && hg.y > bot.entity.position.y + 1) { await this.throwPearlAt(hg); return }
    }
    const other = this.nearestPlayer(32)
    try {
      if (other && r < 0.7) await bot.lookAt(other.position.offset(0, 1.6, 0), false)
      else await bot.look(bot.entity.yaw + (Math.random() - 0.5) * 2.5, (Math.random() - 0.2) * 0.9, false)
    } catch {}
    if (r > 0.75) { // jongkok-berdiri di atas tiang
      bot.setControlState('sneak', true)
      setTimeout(() => { try { bot.setControlState('sneak', false) } catch {} }, 200 + Math.random() * 500)
    }
  }

  async emergencyPearl () {
    if (!this.bot.inventory.items().some(i => i.name === 'ender_pearl')) return false
    return this.throwPearlAt(this.findHighGround(24) || this.zoneCenter())
  }

  async throwPearlAt (target) {
    const bot = this.bot
    const pearl = bot.inventory.items().find(i => i.name === 'ender_pearl')
    if (!pearl) return false
    this.stopMotor()
    const p = bot.entity.position
    const dx = target.x - p.x
    const dz = target.z - p.z
    const dist = Math.hypot(dx, dz)
    try {
      await bot.equip(pearl, 'hand')
      await bot.look(Math.atan2(-dx, -dz), Math.min(0.8, 0.15 + dist / 60), true) // makin jauh makin tinggi
      bot.activateItem()
      this.stats.pearls++
      await sleep(1200)
      return true
    } catch { return false }
  }

  // Titik permukaan tertinggi di sekitar, untuk lari atau pearl ke sana
  findHighGround (radius) {
    const bot = this.bot
    const p = bot.entity.position
    let best = null
    for (let i = 0; i < 12; i++) {
      const a = Math.random() * Math.PI * 2
      const r = 4 + Math.random() * radius
      const x = Math.floor(p.x + Math.cos(a) * r)
      const z = Math.floor(p.z + Math.sin(a) * r)
      if (!this.insideZone(x, z)) continue
      for (let y = Math.floor(p.y) + 10; y > Math.floor(p.y) - 4; y--) {
        const b = bot.blockAt(new Vec3(x, y, z))
        if (isSolid(b)) {
          if (!best || y + 1 > best.y) best = { x: x + 0.5, y: y + 1, z: z + 0.5 }
          break
        }
      }
    }
    return best && best.y > p.y ? best : null
  }

  fleeUphill () {
    this.act = 'kabur'
    const p = this.bot.entity.position
    const hg = this.findHighGround(14)
    const a = Math.random() * Math.PI * 2
    this.setNav(hg ? hg.x : p.x + Math.cos(a) * 8, hg ? hg.z : p.z + Math.sin(a) * 8, { sprint: true, ms: 3000, maxDrop: 5 })
  }

  // ==== Zona ====
  zoneCenter () {
    const b = this.border
    if (!b || b.size > 1e6) return this.bot.entity.position
    return { x: b.x, z: b.z }
  }

  insideZone (x, z, margin = BORDER_MARGIN) {
    const b = this.border
    if (!b || b.size > 1e6) return true
    const half = Math.max(0.5, b.size / 2 - margin)
    return Math.abs(x - b.x) <= half && Math.abs(z - b.z) <= half
  }

  outsideZone () {
    const p = this.bot.entity.position
    return !this.insideZone(p.x, p.z, 1.5)
  }

  // Pilih tujuan berikutnya: mendekati pemain lain, naik ke tanah tinggi, atau titik acak. Kadang berhenti dulu.
  pickRoam (now) {
    this.act = 'jalan'
    const bot = this.bot
    if (!this.pausedLast && Math.random() > this.style.restless) {
      this.pausedLast = true
      this.pauseUntil = now + 400 + Math.random() * 1600
      return
    }
    this.pausedLast = false
    const p = bot.entity.position
    let x, z
    const other = this.nearestPlayer(40)
    const r = Math.random()
    if (other && r < 0.3) {
      x = other.position.x + (Math.random() - 0.5) * 8
      z = other.position.z + (Math.random() - 0.5) * 8
    } else {
      const hg = r < 0.6 ? this.findHighGround(22) : null
      const d = 8 + Math.random() * 22
      const a = Math.random() * Math.PI * 2
      x = hg ? hg.x : p.x + Math.cos(a) * d
      z = hg ? hg.z : p.z + Math.sin(a) * d
    }
    this.setNav(x, z, { sprint: Math.random() < 0.85, ms: 3000 + Math.random() * 6000, hop: this.style.jumpy > 0.35 })
  }

  // ==== Kumpul blok ====
  // Cara pemain: gali 1-2 blok ke bawah, lalu gali dinding di depan (setinggi kaki dan kepala) dan melangkah
  // masuk ke sel yang baru digali. Hasilnya parit yang terus bergerak, dan drop selalu jatuh di dekat kaki.
  // Satu sesi hanya belasan blok, lalu bot lari/bertarung dulu sebelum menggali lagi di tempat lain.
  async gatherBlocks (now) {
    const bot = this.bot
    this.act = 'gali'
    if (this.nav) this.stopMotor()
    if (!bot.entity.onGround) return
    if (this.shaftDepth === 0) {
      this.sessionDug = 0
      this.sessionMax = 8 + Math.floor(Math.random() * 16)
      this.sessionDown = 1 + Math.floor(Math.random() * 2)
      this.trenchDir = null
    }
    const feet = bot.entity.position.floored()
    const endSession = async () => {
      this.shaftDepth = 0
      this.gatherAfter = now + 3000 + Math.random() * 8000
      if (this.inShaft() && this.countBlocks() > 0) await this.pillarBurst(this.shaftExit())
    }
    if (this.sessionDug >= this.sessionMax) return endSession()
    const bad = (b) => !b || b.name === 'lava' || b.name === 'water'

    // a) turun 1-2 blok dulu, kalau aman (di bawahnya padat, bukan gua/cairan, dan lava masih jauh)
    if (this.shaftDepth < this.sessionDown) {
      const below = bot.blockAt(feet.offset(0, -1, 0))
      const below2 = bot.blockAt(feet.offset(0, -2, 0))
      const lavaOk = this.lavaY === null || feet.y - 1 > this.lavaY + GATHER_HEIGHT
      if (below && DIGGABLE.has(below.name) && isSolid(below2) && !bad(below2) && lavaOk) {
        try {
          await this.centerOnBlock(feet)
          await bot.look(bot.entity.yaw, -Math.PI / 2, false)
          await bot.dig(below, true)
          this.stats.blocksDug++
          this.sessionDug++
          this.shaftDepth++
          await sleep(200)
        } catch {}
        return
      }
      this.shaftDepth = this.sessionDown || 1 // tidak bisa turun di sini: langsung gali menyamping
    }

    // b) gali sisi (utamakan arah parit yang sedang dibuat), lalu melangkah masuk kalau kaki dan kepala sudah bolong
    const order = [...SIDES].sort(() => Math.random() - 0.5)
    if (this.trenchDir && Math.random() < 0.8) order.unshift(this.trenchDir)
    for (const [dx, dz] of order) {
      const lower = bot.blockAt(feet.offset(dx, 0, dz))
      const upper = bot.blockAt(feet.offset(dx, 1, dz))
      const target = [upper, lower].find(b => b && DIGGABLE.has(b.name))
      if (!target) continue
      if ([[dx * 2, 0, dz * 2], [dx * 2, 1, dz * 2], [dx, -1, dz], [dx, 2, dz]].some(([x, y, z]) => bad(bot.blockAt(feet.offset(x, y, z))))) continue
      try {
        await bot.lookAt(target.position.offset(0.5, 0.5, 0.5), false)
        await bot.dig(target, true)
        this.stats.blocksDug++
        this.sessionDug++
        this.trenchDir = [dx, dz]
        const open = (b) => b && !isSolid(b)
        if (open(bot.blockAt(feet.offset(dx, 0, dz))) && open(bot.blockAt(feet.offset(dx, 1, dz))) && isSolid(bot.blockAt(feet.offset(dx, -1, dz)))) {
          await this.walkInto(feet.offset(dx, 0, dz))
        }
      } catch {}
      return
    }

    // c) tidak ada lagi yang bisa digali di sini
    return endSession()
  }

  // Jalan satu sel ke sel sebelah (dipakai saat membuat parit)
  async walkInto (cell) {
    const bot = this.bot
    const cx = cell.x + 0.5
    const cz = cell.z + 0.5
    const t0 = Date.now()
    while (Date.now() - t0 < 900) {
      const p = bot.entity.position
      if (Math.abs(p.x - cx) < 0.25 && Math.abs(p.z - cz) < 0.25) break
      await bot.lookAt(new Vec3(cx, p.y + 1.5, cz), true)
      bot.setControlState('forward', true)
      await sleep(50)
    }
    bot.setControlState('forward', false)
  }

  // Berapa blok harus naik supaya kepala keluar dari sumur
  shaftExit () {
    const feet = this.bot.entity.position.floored()
    for (let h = 1; h <= 4; h++) {
      let walls = 0
      for (const [dx, dz] of SIDES) if (isSolid(this.bot.blockAt(feet.offset(dx, h, dz)))) walls++
      if (walls < 3) return h
    }
    return 4
  }

  // ==== Makan & PvP ====
  async eatIfHungry () {
    const bot = this.bot
    const food = bot.inventory.items().find(i => i.name === 'bread' || i.name === 'cooked_beef' || i.name === 'apple')
    if (!food) return
    try {
      await bot.equip(food, 'hand')
      await bot.consume()
    } catch {}
  }

  nearestPlayer (range) {
    const bot = this.bot
    const me = bot.entity.position
    let best = null
    let bestD = range
    for (const e of Object.values(bot.entities)) {
      if (e.type !== 'player' || e === bot.entity || !e.position) continue
      const d = e.position.distanceTo(me)
      if (d < bestD) { best = e; bestD = d }
    }
    return best
  }

  // Kena pukul: yang agresif membalas, yang lain kabur menjauh
  onHurt () {
    if (!this.roundBar || !this.pvp || this.busy) return
    const attacker = this.nearestPlayer(8)
    if (!attacker) return
    const now = Date.now()
    if (Math.random() < this.style.aggression) {
      this.fight = { target: attacker, until: now + 5000 + Math.random() * 5000 }
      this.peaceUntil = 0
    } else if (!this.onPillar()) {
      const p = this.bot.entity.position
      const dx = p.x - attacker.position.x
      const dz = p.z - attacker.position.z
      const d = Math.hypot(dx, dz) || 1
      this.fight = null
      this.peaceUntil = now + 4000
      this.setNav(p.x + dx / d * 10, p.z + dz / d * 10, { sprint: true, ms: 2500, hop: true })
    }
  }

  // Pilih lawan, kejar sambil sprint, pukul saat dekat sambil strafe, lempar snowball saat agak jauh.
  // Setelah beberapa detik bertarung ada masa tenang supaya bot juga melakukan hal lain.
  async combat (onPillar, now) {
    const bot = this.bot
    const me = bot.entity.position
    let f = this.fight
    if (f && (now > f.until || this.navFailed || !f.target.isValid || !f.target.position || f.target.position.distanceTo(me) > 22)) {
      this.navFailed = false
      this.fight = f = null
      this.peaceUntil = now + 5000 + Math.random() * 20000 * (1.2 - this.style.aggression)
      if (this.nav?.entity) this.nav = null
    }
    if (!f && now > this.peaceUntil) {
      const t = this.nearestPlayer(onPillar ? 4 : 4 + this.style.aggression * 9)
      if (t && this.insideZone(t.position.x, t.position.z, 0)) {
        f = this.fight = { target: t, until: now + 3000 + Math.random() * 6000 }
      } else {
        this.peaceUntil = now + 1000
      }
    }

    // Siapa pun yang menempel dipukul (dorong dari tiang), walau bukan target utama
    const close = this.nearestPlayer(3.2)
    if (close && now - this.lastHit > 520 + Math.random() * 220) {
      this.lastHit = now
      try {
        await bot.lookAt(close.position.offset(0, 1.3, 0), true)
        bot.attack(close)
        this.stats.hits++
      } catch {}
    }
    if (f) await this.throwSnowball(f.target, now)
    else if (onPillar) await this.throwSnowball(this.nearestPlayer(SNOWBALL_RANGE), now)

    if (!f || onPillar || this.inShaft()) return false
    this.act = 'tarung'
    const d = f.target.position.distanceTo(me)
    if (this.nav?.entity !== f.target) {
      this.setNav(f.target.position.x, f.target.position.z, { entity: f.target, ms: f.until - now, range: 2.3, hop: this.style.jumpy > 0.5 })
    }
    const nav = this.nav
    nav.sprint = d > 3.5
    if (d < 4.5 && now > nav.strafeUntil && Math.random() < 0.6) { // strafe kiri-kanan saat duel
      nav.strafe = Math.random() < 0.5 ? 'left' : 'right'
      nav.strafeUntil = now + 250 + Math.random() * 500
    }
    return true
  }

  async throwSnowball (target, now) {
    const bot = this.bot
    if (!target || !target.position || now - this.lastSnowball < SNOWBALL_COOLDOWN_MS) return false
    const ball = bot.inventory.items().find(i => i.name === 'snowball')
    if (!ball) return false
    const d = target.position.distanceTo(bot.entity.position)
    if (d < 4 || d > SNOWBALL_RANGE) return false
    this.lastSnowball = now + Math.random() * 1500
    try {
      await bot.equip(ball, 'hand')
      await bot.lookAt(target.position.offset(0, 1.4 + d * 0.06, 0), true)
      bot.activateItem()
      this.stats.snowballs++
      if (ENABLE_CHAT && Math.random() < 0.1) bot.chat('kena!')
      return true
    } catch { return false }
  }

  writeStats () {
    try {
      const dir = path.join(process.cwd(), 'results', 'bot_stats')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, `${this.username}.json`), JSON.stringify(this.stats, null, 1))
    } catch {}
  }

  stop () {
    this.stopped = true
    this.writeStats()
    try { this.bot.quit() } catch {}
  }
}

async function main () {
  const bots = []
  console.log(`Starting ${BOTS_PER_PROCESS} lava bots (${PREFIX}${START_ID}-${PREFIX}${START_ID + BOTS_PER_PROCESS - 1}) -> ${SERVER_HOST}:${SERVER_PORT} v${VERSION}`)

  const shutdown = () => {
    bots.forEach(b => b.stop())
    setTimeout(() => process.exit(0), 500)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  // Orchestrator (Windows juga) menghentikan proses dengan rapi dengan menutup stdin
  if (process.argv.includes('--stdin-control')) {
    process.stdin.on('end', shutdown)
    process.stdin.resume()
  }

  for (let i = 0; i < BOTS_PER_PROCESS; i++) {
    const b = new LavaBot(START_ID + i)
    bots.push(b)
    try { b.connect() } catch (e) { console.error(`[${b.username}] failed: ${e.message}`) }
    if (i < BOTS_PER_PROCESS - 1) await sleep(JOIN_DELAY_MS)
  }
  console.log(`Process ready with ${bots.length} bots`)
}

process.on('uncaughtException', (e) => console.error('uncaught', e?.message || e))
process.on('unhandledRejection', () => {})

main()
