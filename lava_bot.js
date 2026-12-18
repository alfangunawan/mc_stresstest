// Bot peserta "Lava is Rising" (ALSTORE CUP) untuk stress test plugin AlstoreLava.
//
// Satu proses Node menjalankan beberapa bot (--bots-per-process) supaya 30 bot tetap ringan di laptop.
// Perilaku bot mengikuti fase yang dikirim plugin lewat gamemode:
//   ADVENTURE / lainnya  -> di lobby: jalan-jalan kecil supaya tetap ada gerakan
//   SURVIVAL             -> ikut ronde: kumpulkan tanah, bangun tiang saat lava naik, tetap di dalam zona,
//                           makan roti, lempar snowball ke pemain lain, ender pearl saat darurat
//   SPECTATOR            -> sudah mati / menonton: diam
//
// Ketinggian lava dibaca dari boss bar plugin ("Lava Y=.."); zona dibaca dari paket world border.

const { EventEmitter } = require('events')
EventEmitter.defaultMaxListeners = 50

const fs = require('fs')
const path = require('path')
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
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
const JOIN_TIMEOUT_MS = 60000 // belum spawn sekian lama = tertahan, putus lalu coba lagi

// ==== Tuning ====
const TICK_MS = 400 // seberapa sering otak bot berpikir
const SAFE_HEIGHT = 3 // di bawah ini = darurat (kaki terlalu dekat lava)
const KEEP_HEIGHT = 6 // tiang terus dinaikkan supaya kaki minimal sekian blok di atas lava
const GATHER_HEIGHT = 9 // masih boleh turun menggali selama kaki lebih dari sekian blok di atas lava
const BLOCK_TARGET = 32 // stok blok yang dikumpulkan sebelum berhenti menggali
const BORDER_MARGIN = 4 // jarak aman dari tepi zona
const SNOWBALL_RANGE = 18
const SNOWBALL_COOLDOWN_MS = 4000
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

class LavaBot {
  constructor (id) {
    this.id = id
    this.username = `${PREFIX}${id}`.slice(0, 16)
    this.stopped = false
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
    this.lastWanderGoal = 0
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
    this.bot.loadPlugin(pathfinder)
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
      const moves = new Movements(bot)
      moves.canDig = true
      moves.allow1by1towers = true
      moves.allowParkour = true
      moves.allowSprinting = true
      moves.maxDropDown = 3
      moves.scafoldingBlocks = [...PLACEABLE].map(n => bot.registry.blocksByName[n]?.id).filter(Boolean)
      bot.pathfinder.setMovements(moves)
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
      try { bot.pathfinder.setGoal(null) } catch {}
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
    bot.on('respawn', () => { this.lavaY = null; this.roundBar = false })

    bot.on('kicked', (reason) => {
      const text = typeof reason === 'string' ? reason : JSON.stringify(reason)
      this.stats.kicks.push({ at: Date.now(), reason: text.slice(0, 300) })
      this.log(`kicked: ${text.slice(0, 160)}`)
    })
    bot.on('error', (e) => this.log(`error: ${e?.message || e}`))
    bot.on('end', (reason) => {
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
        if (!this.busy) {
          this.busy = true
          try { await this.think() } finally { this.busy = false }
        }
        if (++n % 25 === 0) this.writeStats()
      } catch {}
      await sleep(TICK_MS + Math.random() * 150)
    }
  }

  async think () {
    const bot = this.bot
    this.stats.lastSeen = Date.now()
    const mode = bot.game?.gameMode
    if (mode === 'spectator') return
    // Ronde = survival DAN boss bar lava terlihat. Lobby server bisa juga survival (default game type),
    // jadi gamemode saja tidak cukup: tanpa cek ini bot menggali/jalan di lobby (void) sebelum ronde mulai.
    if (mode !== 'survival' || !this.roundBar) return this.lobbyIdle()
    this.stats.roundThinks++
    const held = this.countBlocks()
    if (held > this.stats.maxBlocksHeld) this.stats.maxBlocksHeld = held

    const pos = bot.entity.position
    if (this.lavaY !== null) {
      const above = Math.floor(pos.y) - this.lavaY
      if (this.stats.maxHeightAboveLava === null || above > this.stats.maxHeightAboveLava) {
        this.stats.maxHeightAboveLava = above
      }
    }

    await this.eatIfHungry()

    // 1. Bahaya lava: naik dulu
    if (this.inLavaDanger()) {
      if (this.countBlocks() > 0) return this.pillarUp()
      return this.emergencyPearl()
    }

    // 2. Di luar zona: kembali ke tengah
    if (this.outsideZone()) return this.walkToZone()

    // 3. Lempar snowball kalau ada target
    if (await this.throwSnowball()) return

    // 4. Jaga jarak di atas lava: naikkan tiang begitu lava mendekat
    if (this.lavaY !== null && pos.y < this.lavaY + KEEP_HEIGHT && held > 0) return this.pillarUp()

    // 5. Kumpulkan blok selama lava masih jauh
    if (held < BLOCK_TARGET && this.canStillGather()) return this.gatherBlock()

    // 6. Sisanya jalan-jalan kecil di zona (di atas tiang: hanya menoleh)
    return this.wanderInZone(12)
  }

  // ==== Lobby ====
  async lobbyIdle () {
    // Lobby bisa berupa pulau di world void: jangan jalan, cukup menoleh supaya tetap ada paket gerak
    if (Math.random() < 0.15) {
      try { await this.bot.look(Math.random() * Math.PI * 2, (Math.random() - 0.5) * 0.6, false) } catch {}
    }
  }

  // ==== Lava ====
  inLavaDanger () {
    const bot = this.bot
    const y = bot.entity.position.y
    if (bot.entity.isInLava) return true
    if (this.lavaY !== null && y < this.lavaY + SAFE_HEIGHT) return true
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

  async pillarUp () {
    const bot = this.bot
    const item = bot.inventory.items().find(i => PLACEABLE.has(i.name))
    if (!item) return
    try { bot.pathfinder.setGoal(null) } catch {}
    bot.clearControlStates()

    // Kepala terhalang daun/rumput: bersihkan dulu
    const head = bot.blockAt(bot.entity.position.offset(0, 2, 0))
    if (head && head.boundingBox === 'block') {
      if (SOFT_HEADROOM.has(head.name) || DIGGABLE.has(head.name)) {
        try { await bot.dig(head, true); this.stats.blocksDug++ } catch {}
      } else {
        return this.wanderNear(3, 3000) // tertutup batu: geser sedikit
      }
    }

    // Harus berdiri di tanah dan di tengah blok, kalau tidak blok baru menabrak badan sendiri
    if (!bot.entity.onGround) return
    const feet = bot.entity.position.floored()
    const below = bot.blockAt(feet.offset(0, -1, 0))
    if (!below || below.boundingBox !== 'block') return
    this.stats.pillarAttempts++
    try {
      await this.centerOnBlock(feet)
      await bot.equip(item, 'hand')
      await bot.look(bot.entity.yaw, -Math.PI / 2, true)
      const startY = bot.entity.position.y
      bot.setControlState('jump', true)
      const t0 = Date.now()
      while (bot.entity.position.y < startY + 1.1 && Date.now() - t0 < 900) await sleep(25)
      await bot.placeBlock(below, new Vec3(0, 1, 0))
      this.stats.blocksPlaced++
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 80)
      this.stats.pillarErrors[msg] = (this.stats.pillarErrors[msg] || 0) + 1
    } finally {
      bot.setControlState('jump', false)
    }
  }

  async centerOnBlock (feet) {
    const bot = this.bot
    const cx = feet.x + 0.5
    const cz = feet.z + 0.5
    const t0 = Date.now()
    while (Date.now() - t0 < 1200) {
      const p = bot.entity.position
      if (Math.abs(p.x - cx) < 0.2 && Math.abs(p.z - cz) < 0.2) break
      await bot.lookAt(new Vec3(cx, p.y, cz), true)
      bot.setControlState('forward', true)
      bot.setControlState('sneak', true) // jangan sampai jatuh dari tepi
      await sleep(50)
      bot.setControlState('forward', false)
    }
    bot.setControlState('forward', false)
    bot.setControlState('sneak', false)
  }

  async emergencyPearl () {
    const bot = this.bot
    const pearl = bot.inventory.items().find(i => i.name === 'ender_pearl')
    if (!pearl) {
      // Tidak ada apa-apa: lari ke arah blok tertinggi terdekat
      return this.wanderNear(8, 3000)
    }
    const c = this.zoneCenter()
    const p = bot.entity.position
    const yaw = Math.atan2(-(c.x - p.x), -(c.z - p.z))
    try {
      await bot.equip(pearl, 'hand')
      await bot.look(yaw, 0.5, true)
      bot.activateItem()
      this.stats.pearls++
      await sleep(1200)
    } catch {}
  }

  // ==== Zona ====
  zoneCenter () {
    const b = this.border
    if (!b || b.size > 1e6) return this.bot.entity.position
    return { x: b.x, z: b.z }
  }

  outsideZone () {
    const b = this.border
    if (!b || b.size > 1e6) return false
    const p = this.bot.entity.position
    const half = b.size / 2 - BORDER_MARGIN
    if (half <= 1) return Math.abs(p.x - b.x) > 1 || Math.abs(p.z - b.z) > 1
    return Math.abs(p.x - b.x) > half || Math.abs(p.z - b.z) > half
  }

  async walkToZone () {
    const c = this.zoneCenter()
    const b = this.border
    const r = Math.max(1, Math.min(10, b.size / 4))
    await this.gotoXZ(c.x + (Math.random() - 0.5) * r, c.z + (Math.random() - 0.5) * r, 2, 8000)
  }

  async wanderInZone (radius) {
    if (Date.now() - this.lastWanderGoal < 3000) return
    this.lastWanderGoal = Date.now()
    const p = this.bot.entity.position
    let x = p.x + (Math.random() - 0.5) * radius * 2
    let z = p.z + (Math.random() - 0.5) * radius * 2
    const b = this.border
    if (b && b.size < 1e6) {
      const half = Math.max(1, b.size / 2 - BORDER_MARGIN)
      x = Math.max(b.x - half, Math.min(b.x + half, x))
      z = Math.max(b.z - half, Math.min(b.z + half, z))
    }
    // Di atas tiang: jangan turun ke lava, cukup berputar
    if (this.lavaY !== null && p.y < this.lavaY + GATHER_HEIGHT + 2) {
      await this.bot.look(Math.random() * Math.PI * 2, 0, false)
      return
    }
    await this.gotoXZ(x, z, 2, 5000)
  }

  async wanderNear (radius, timeoutMs) {
    const p = this.bot.entity.position
    await this.gotoXZ(p.x + (Math.random() - 0.5) * radius * 2, p.z + (Math.random() - 0.5) * radius * 2, 1, timeoutMs)
  }

  async gotoXZ (x, z, range, timeoutMs) {
    const bot = this.bot
    const goal = new goals.GoalNearXZ(x, z, range)
    let timer
    try {
      await Promise.race([
        bot.pathfinder.goto(goal),
        new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs) })
      ])
    } catch {
    } finally {
      clearTimeout(timer)
      try { bot.pathfinder.setGoal(null) } catch {}
    }
  }

  // ==== Kumpul blok ====
  async gatherBlock () {
    const bot = this.bot
    const ids = [...DIGGABLE].map(n => bot.registry.blocksByName[n]?.id).filter(v => v !== undefined)
    const feet = bot.entity.position.floored()
    const found = bot.findBlocks({ matching: ids, maxDistance: 5, count: 30 })
      .filter(p => !(p.x === feet.x && p.z === feet.z)) // jangan gali pijakan sendiri
      .filter(p => p.y >= feet.y - 1 && p.y <= feet.y + 1)
    if (found.length === 0) return this.wanderInZone(8)
    const target = bot.blockAt(found[Math.floor(Math.random() * Math.min(5, found.length))])
    if (!target) return
    try {
      if (bot.entity.position.distanceTo(target.position.offset(0.5, 0.5, 0.5)) > 4.2) {
        await this.gotoXZ(target.position.x + 0.5, target.position.z + 0.5, 2, 4000)
      }
      await bot.dig(target, true)
      this.stats.blocksDug++
      // ambil drop
      await this.gotoXZ(target.position.x + 0.5, target.position.z + 0.5, 0, 1500)
    } catch {}
  }

  // ==== Makan & PvP ====
  async eatIfHungry () {
    const bot = this.bot
    if (bot.food > 14) return
    const food = bot.inventory.items().find(i => i.name === 'bread' || i.name === 'cooked_beef' || i.name === 'apple')
    if (!food) return
    try {
      await bot.equip(food, 'hand')
      await bot.consume()
    } catch {}
  }

  async throwSnowball () {
    const bot = this.bot
    if (Date.now() - this.lastSnowball < SNOWBALL_COOLDOWN_MS) return false
    const ball = bot.inventory.items().find(i => i.name === 'snowball')
    if (!ball) return false
    const me = bot.entity.position
    const target = Object.values(bot.entities)
      .filter(e => e.type === 'player' && e !== bot.entity && e.position.distanceTo(me) < SNOWBALL_RANGE)
      .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0]
    if (!target) return false
    this.lastSnowball = Date.now()
    try {
      const d = target.position.distanceTo(me)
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
