import argparse
import asyncio
import csv
import glob
import json
import math
import os
import re
import socket
import struct
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta


# ---------------------------------------------------------------------------
# RCON (tanpa dependency tambahan)
# ---------------------------------------------------------------------------

class RconClient:
    """Klien RCON Minecraft minimal (protokol Source RCON)."""

    AUTH = 3
    COMMAND = 2

    def __init__(self, host, port, password, timeout=5.0):
        self.host = host
        self.port = int(port)
        self.password = password
        self.timeout = timeout
        self.sock = None
        self.req_id = 0

    def connect(self):
        self.sock = socket.create_connection((self.host, self.port), timeout=self.timeout)
        self._send(self.AUTH, self.password)
        rid, _ = self._recv()
        if rid == -1:
            self.close()
            raise PermissionError("Password RCON salah")

    def close(self):
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass
        self.sock = None

    def command(self, cmd):
        if self.sock is None:
            self.connect()
        self._send(self.COMMAND, cmd)
        _, body = self._recv()
        return body

    def _send(self, kind, body):
        self.req_id += 1
        payload = struct.pack('<ii', self.req_id, kind) + body.encode('utf-8') + b'\x00\x00'
        self.sock.sendall(struct.pack('<i', len(payload)) + payload)

    def _recv_exact(self, n):
        data = b''
        while len(data) < n:
            chunk = self.sock.recv(n - len(data))
            if not chunk:
                raise ConnectionError("RCON terputus")
            data += chunk
        return data

    def _recv(self):
        (length,) = struct.unpack('<i', self._recv_exact(4))
        data = self._recv_exact(length)
        rid, _kind = struct.unpack('<ii', data[:8])
        return rid, data[8:-2].decode('utf-8', errors='replace')


COLOR_CODES = re.compile(r'§.')
NUMBER = r'\*?(\d+(?:\.\d+)?)'


def strip_colors(text):
    return COLOR_CODES.sub('', text or '')


def parse_tps(text):
    """Paper: 'TPS from last 1m, 5m, 15m: 20.0, 20.0, 20.0' -> 20.0 (1m)."""
    m = re.search(r'TPS from last[^:]*:\s*' + NUMBER, strip_colors(text))
    return float(m.group(1)) if m else None


def parse_mspt(text):
    """Paper: 'Server tick times (avg/min/max) from last 5s, 10s, 1m:\n◴ 1.2/0.8/3.4, ...' -> (avg, max) 5s."""
    m = re.search(r'(\d+(?:\.\d+)?)/(\d+(?:\.\d+)?)/(\d+(?:\.\d+)?)', strip_colors(text))
    return (float(m.group(1)), float(m.group(3))) if m else (None, None)


def parse_players(text):
    m = re.search(r'There are (\d+)', strip_colors(text))
    return int(m.group(1)) if m else None


def parse_lava_status(text):
    """Baris dari /lava status plugin AlstoreLava."""
    t = strip_colors(text)
    out = {'lava_y': None, 'alive': None, 'deferred_layers': None, 'round_seconds': None}
    m = re.search(r'Lava: Y=(-?\d+)', t)
    if m:
        out['lava_y'] = int(m.group(1))
    m = re.search(r'Sisa pemain reguler: (\d+)', t)
    if m:
        out['alive'] = int(m.group(1))
    m = re.search(r'lapis tertunda: (\d+)', t)
    if m:
        out['deferred_layers'] = int(m.group(1))
    m = re.search(r'Waktu ronde: (\d+) detik', t)
    if m:
        out['round_seconds'] = int(m.group(1))
    return out


class ServerMonitor:
    """Mencatat TPS, MSPT, jumlah pemain, dan status ronde lava ke CSV tiap beberapa detik."""

    FIELDS = ['time', 'elapsed_s', 'tps_1m', 'mspt_avg_5s', 'mspt_max_5s', 'players',
              'lava_y', 'alive', 'deferred_layers', 'round_seconds']

    def __init__(self, server_cfg, csv_path, interval=5.0, lava_status=True):
        self.cfg = server_cfg
        self.csv_path = csv_path
        self.interval = interval
        self.lava_status = lava_status
        self.rows = []
        self.ok = False
        self._stop = threading.Event()
        self._thread = None
        self.rcon = None

    def start(self):
        if not self.cfg.get('rcon_port') or not self.cfg.get('rcon_password'):
            print("[monitor] RCON tidak diatur di config.json -> TPS tidak dicatat")
            return
        self.rcon = RconClient(self.cfg.get('rcon_host', self.cfg['host']),
                               self.cfg['rcon_port'], self.cfg['rcon_password'])
        try:
            self.rcon.connect()
            self.ok = True
            print(f"[monitor] RCON tersambung, mencatat tiap {self.interval:.0f} detik ke {self.csv_path}")
        except Exception as e:
            print(f"[monitor] RCON gagal ({e}) -> TPS tidak dicatat")
            return
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=self.interval + 5)
        if self.rcon:
            self.rcon.close()

    def _cmd(self, cmd):
        try:
            return self.rcon.command(cmd)
        except Exception:
            # sambung ulang sekali
            try:
                self.rcon.close()
                self.rcon.connect()
                return self.rcon.command(cmd)
            except Exception:
                return ''

    def _run(self):
        start = time.time()
        os.makedirs(os.path.dirname(self.csv_path), exist_ok=True)
        with open(self.csv_path, 'w', newline='', encoding='utf-8') as f:
            writer = csv.DictWriter(f, fieldnames=self.FIELDS)
            writer.writeheader()
            while not self._stop.is_set():
                row = {'time': datetime.now().strftime('%H:%M:%S'),
                       'elapsed_s': int(time.time() - start)}
                row['tps_1m'] = parse_tps(self._cmd('tps'))
                row['mspt_avg_5s'], row['mspt_max_5s'] = parse_mspt(self._cmd('mspt'))
                row['players'] = parse_players(self._cmd('list'))
                if self.lava_status:
                    row.update(parse_lava_status(self._cmd('lava status')))
                writer.writerow(row)
                f.flush()
                self.rows.append(row)
                self._stop.wait(self.interval)

    def summary(self):
        def vals(key):
            return [r[key] for r in self.rows if r.get(key) is not None]
        tps = vals('tps_1m')
        mspt = vals('mspt_avg_5s')
        mspt_max = vals('mspt_max_5s')
        deferred = vals('deferred_layers')
        out = {'samples': len(self.rows)}
        if tps:
            out.update(avg_tps=round(sum(tps) / len(tps), 2), min_tps=min(tps))
        if mspt:
            out.update(avg_mspt=round(sum(mspt) / len(mspt), 2), worst_mspt_avg=max(mspt))
            out['samples_over_50mspt'] = sum(1 for v in mspt if v > 50)
        if mspt_max:
            out['worst_mspt_spike'] = max(mspt_max)
        if deferred:
            out['max_deferred_layers'] = max(deferred)
        # MSPT terburuk per Y lava: menunjukkan lapis mana yang paling berat
        worst_by_y = {}
        for r in self.rows:
            if r.get('lava_y') is not None and r.get('mspt_avg_5s') is not None:
                worst_by_y[r['lava_y']] = max(worst_by_y.get(r['lava_y'], 0), r['mspt_avg_5s'])
        if worst_by_y:
            top = sorted(worst_by_y.items(), key=lambda kv: -kv[1])[:5]
            out['heaviest_lava_y'] = [{'lava_y': y, 'mspt': m} for y, m in top]
        return out


# ---------------------------------------------------------------------------
# Bot
# ---------------------------------------------------------------------------

class SequentialBotManager:
    """
    Menyalakan bot berurutan dengan jeda per bot supaya tidak kena connection throttle.
    Beberapa bot bisa berjalan dalam satu proses Node (bots_per_process) supaya hemat RAM.
    """

    def __init__(self, server_host, server_port, node_path="node", script="wander_bot.js",
                 prefix="W_", version=None, extra_args=None):
        self.server_host = server_host
        self.server_port = server_port
        self.node_path = node_path
        self.script = script
        self.prefix = prefix
        self.version = version
        self.extra_args = extra_args or []
        self.procs = []

    def spawn_sequential(self, total_bots, delay_per_bot=6.0, bots_per_process=1):
        bots_per_process = max(1, int(bots_per_process))
        n_procs = math.ceil(total_bots / bots_per_process)
        print(f"\n{'=' * 60}")
        print("MENYALAKAN BOT")
        print(f"{'=' * 60}")
        print(f"Script:               {self.script}")
        print(f"Total bot:            {total_bots} ({n_procs} proses x {bots_per_process} bot)")
        print(f"Jeda per bot:         {delay_per_bot}s")
        print(f"Perkiraan waktu join: ~{(total_bots * delay_per_bot) / 60:.1f} menit")
        print(f"{'=' * 60}\n")

        spawned = 0
        next_id = 0
        for idx in range(n_procs):
            count = min(bots_per_process, total_bots - next_id)
            proc = self._spawn_process(next_id, count, delay_per_bot)
            if proc:
                self.procs.append(proc)
                spawned += count
                print(f"  [proses {idx + 1}/{n_procs}] {self.prefix}{next_id}..{self.prefix}{next_id + count - 1} mulai join")
            next_id += count
            # proses berikutnya mulai setelah semua bot proses ini selesai join
            if idx < n_procs - 1:
                time.sleep(count * delay_per_bot)

        print(f"\nSemua proses berjalan ({spawned}/{total_bots} bot). Menunggu 20 detik untuk stabil...")
        time.sleep(20)
        return spawned

    def _spawn_process(self, start_id, count, delay_per_bot):
        cmd = [self.node_path, self.script,
               "--host", str(self.server_host),
               "--port", str(self.server_port),
               "--bots-per-process", str(count),
               "--start-id", str(start_id),
               "--join-delay", str(delay_per_bot),
               "--prefix", self.prefix,
               "--stdin-control"]
        if self.version:
            cmd += ["--version", str(self.version)]
        cmd += self.extra_args
        try:
            env = os.environ.copy()
            env['NODE_OPTIONS'] = f'--max-old-space-size={256 + 64 * count}'
            p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, text=True, encoding='utf-8',
                                 errors='replace', env=env, bufsize=1)
            threading.Thread(target=self._log_output, args=(p,), daemon=True).start()
            return p
        except Exception as e:
            print(f"      XX Gagal menjalankan node: {e}")
            return None

    def _log_output(self, proc):
        try:
            for line in proc.stdout:
                line = ''.join(c if ord(c) < 128 else '' for c in line.strip())
                if not line:
                    continue
                low = line.lower()
                if 'successfully spawned' in low:
                    print(f"      {line.split(']')[0]}] OK masuk server")
                elif '[debug]' in low:
                    print(f"      {line[:200]}")
                elif any(k in low for k in ('kicked', 'throttled', 'econnreset', 'uncaught', 'error',
                                            'terputus', 'tertahan', 'tahap ->')):
                    print(f"      {line[:160]}")
        except Exception:
            pass

    def stop_all(self):
        print("\nMenghentikan semua bot...")
        for p in self.procs:
            try:
                if p.poll() is None and p.stdin:
                    p.stdin.close()  # bot menyimpan statistik lalu keluar
            except Exception:
                pass
        deadline = time.time() + 5
        for p in self.procs:
            try:
                p.wait(timeout=max(0.1, deadline - time.time()))
            except Exception:
                try:
                    p.terminate()
                    p.wait(timeout=3)
                except Exception:
                    try:
                        p.kill()
                    except Exception:
                        pass
        self.procs.clear()
        print("Semua bot berhenti.\n")


# ---------------------------------------------------------------------------
# Tester
# ---------------------------------------------------------------------------

BOT_TYPES = {
    'wander': {'script': 'wander_bot.js', 'prefix': 'W_'},
    'lava': {'script': 'lava_bot.js', 'prefix': 'LR_'},
}


class EnhancedPerformanceTester:

    def __init__(self, config_path="config.json", debug=False):
        self.debug = debug
        with open(config_path, 'r', encoding='utf-8') as f:
            self.config = json.load(f)
        self.server = self.config["server"]
        self.server_host = self.server["host"]
        self.server_port = self.server["port"]
        self.test_start_time = None

    async def run_test(self, scenario_name="quick"):
        if isinstance(scenario_name, dict):
            scenario = scenario_name
            label = 'custom'
        else:
            scenario = self.config["scenarios"].get(scenario_name)
            label = scenario_name
            if not scenario:
                print(f"Skenario '{scenario_name}' tidak ada di config.json!")
                return

        bot_type = scenario.get('bot', 'wander')
        bot_def = BOT_TYPES.get(bot_type)
        if not bot_def:
            print(f"Jenis bot '{bot_type}' tidak dikenal (pilihan: {', '.join(BOT_TYPES)})")
            return
        delay = float(scenario.get('join_delay_seconds', 6.0))
        per_proc = int(scenario.get('bots_per_process', 1 if bot_type == 'wander' else 10))
        version = scenario.get('version', self.server.get('version'))

        print(f"\n{'=' * 70}")
        print("MINECRAFT SERVER PERFORMANCE TEST")
        print(f"{'=' * 70}")
        print(f"Skenario:        {label.upper()}")
        print(f"Deskripsi:       {scenario.get('description', '-')}")
        print(f"Jenis bot:       {bot_type}")
        print(f"Jumlah bot:      {scenario['player_count']}")
        print(f"Durasi:          {scenario['duration_minutes']} menit (0 = sampai Ctrl+C)")
        print(f"Server:          {self.server_host}:{self.server_port}" + (f" (bot v{version})" if version else ""))
        print(f"{'=' * 70}\n")
        if bot_type == 'lava':
            print("Langkah di server (console/admin), setelah semua bot masuk:")
            print("  1. cup.enabled: false di config AlstoreLava, bot TIDAK di-op")
            print("  2. /lava start kualifikasi   (atau final)")
            print("  3. opsional: /lava speed 4   supaya ronde 40 menit selesai ~10 menit\n")

        self.test_start_time = datetime.now()
        stamp = self.test_start_time.strftime('%Y%m%d_%H%M%S')
        stats_dir = os.path.join('results', 'bot_stats')
        for old in glob.glob(os.path.join(stats_dir, f"{bot_def['prefix']}*.json")):
            try:
                os.remove(old)
            except OSError:
                pass

        monitor = ServerMonitor(self.server, os.path.join('results', f'monitor_{label}_{stamp}.csv'),
                                interval=float(scenario.get('monitor_interval_seconds', 5)),
                                lava_status=(bot_type == 'lava'))
        monitor.start()

        manager = SequentialBotManager(self.server_host, self.server_port,
                                       script=bot_def['script'], prefix=bot_def['prefix'],
                                       version=version,
                                       extra_args=['--debug'] if self.debug else None)
        spawned = 0
        try:
            spawned = manager.spawn_sequential(scenario['player_count'], delay, per_proc)
            if spawned == 0:
                print("XX Tidak ada bot yang jalan. Tes dibatalkan.")
                return
            await self._wait(scenario['duration_minutes'], monitor)
        except (KeyboardInterrupt, asyncio.CancelledError):
            print("\n\n>>> TES DIHENTIKAN")
        finally:
            manager.stop_all()
            monitor.stop()
            self._generate_report(label, scenario, bot_def['prefix'], spawned, monitor, stamp)

    async def _wait(self, minutes, monitor):
        start = time.time()
        total = minutes * 60
        while total <= 0 or time.time() - start < total:
            elapsed = (time.time() - start) / 60
            last = monitor.rows[-1] if monitor.rows else {}
            info = ''
            if last:
                info = f" | TPS {last.get('tps_1m')} MSPT {last.get('mspt_avg_5s')} pemain {last.get('players')}"
                if last.get('lava_y') is not None:
                    info += f" lava Y={last['lava_y']} hidup {last.get('alive')}"
            target = f"/{minutes:g}" if total > 0 else ""
            print(f"    {elapsed:.1f}{target} menit{info}          ", end='\r')
            await asyncio.sleep(5)

    def _generate_report(self, label, scenario, prefix, spawned, monitor, stamp):
        report = {
            'scenario': label,
            'bot': scenario.get('bot', 'wander'),
            'bots_requested': scenario['player_count'],
            'bots_started': spawned,
            'start': self.test_start_time.strftime('%Y-%m-%d %H:%M:%S'),
            'end': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
            'server': monitor.summary(),
        }

        bots = []
        for f in glob.glob(os.path.join('results', 'bot_stats', f'{prefix}*.json')):
            try:
                with open(f, 'r', encoding='utf-8') as sf:
                    bots.append(json.load(sf))
            except Exception:
                pass
        if bots:
            agg = {'bots_with_stats': len(bots)}
            for key in ('deaths', 'blocksPlaced', 'pillarAttempts', 'blocksDug', 'snowballs', 'pearls', 'hits',
                        'distance2D', 'uniqueChunks', 'connects'):
                values = [b.get(key, 0) or 0 for b in bots]
                if any(values):
                    agg[key] = round(sum(values), 1)
            held = [b.get('maxBlocksHeld', 0) or 0 for b in bots]
            if any(held):
                agg['maxBlocksHeld_per_bot'] = held
            errors = {}
            for b in bots:
                for msg, n in (b.get('pillarErrors') or {}).items():
                    errors[msg] = errors.get(msg, 0) + n
            if errors:
                agg['pillar_errors'] = errors
            drops = [d for b in bots for d in (b.get('disconnects') or [])]
            if drops:
                reasons = {}
                for d in drops:
                    key = f"{d.get('reason') or '-'} (tahap {d.get('state')}, sudah spawn: {d.get('spawned')})"
                    reasons[key] = reasons.get(key, 0) + 1
                agg['disconnect_reasons'] = reasons
            deaths = [d for b in bots for d in (b.get('deathLog') or [])]
            if deaths:
                agg['deaths_in_round'] = sum(1 for d in deaths if d.get('inRound'))
                agg['deaths_outside_round'] = sum(1 for d in deaths if not d.get('inRound'))
                agg['death_samples'] = [{k: d.get(k) for k in ('inRound', 'y', 'lavaY', 'blocks')}
                                        for d in deaths[:10]]
            kicks = [k for b in bots for k in b.get('kicks', [])]
            if kicks:
                agg['kicks'] = len(kicks)
                counts = {}
                for k in kicks:
                    key = k.get('key') or k.get('reason') or '-'
                    counts[key] = counts.get(key, 0) + 1
                agg['kick_reasons'] = counts
                ctx = ('key', 'inRound', 'roundSec', 'act', 'mode', 'onGround', 'physics', 'y',
                       'msSinceTeleport', 'msSinceDeath')
                agg['kick_samples'] = [{c: k.get(c) for c in ctx} for k in kicks[:20]]
            for field in ('pillarJumpFails', 'badMovePackets', 'sinkTicks', 'forcedMoves'):
                total = sum(b.get(field) or 0 for b in bots)
                if total:
                    agg[field] = total
            bad = [b['badMoveSample'] for b in bots if b.get('badMoveSample')]
            if bad:
                agg['bad_move_samples'] = bad[:5]
            report['bots'] = agg

        os.makedirs('results', exist_ok=True)
        path = os.path.join('results', f'report_{label}_{stamp}.json')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(report, f, indent=2, ensure_ascii=False)

        print(f"\n{'=' * 70}")
        print(f"LAPORAN - {label.upper()}")
        print(f"{'=' * 70}")
        print(json.dumps(report, indent=2, ensure_ascii=False))
        print(f"\nDisimpan: {path}")
        if monitor.rows:
            print(f"Data per {monitor.interval:.0f} detik: {monitor.csv_path}")
        print(f"{'=' * 70}\n")


def ask_scenario(tester):
    print("Skenario yang tersedia:")
    for idx, (name, cfg) in enumerate(tester.config["scenarios"].items(), 1):
        print(f"  {idx}. {name:12s} - {cfg.get('description', '')}")
    print("  custom       - atur sendiri")
    print("\nKetik nama skenario (Enter = quick): ", end='')
    choice = input().strip()
    if not choice:
        return "quick"
    names = list(tester.config["scenarios"])
    if choice.isdigit() and 1 <= int(choice) <= len(names):
        return names[int(choice) - 1]
    if choice != "custom":
        return choice
    try:
        bot = input("Jenis bot (lava/wander, Enter = lava): ").strip() or 'lava'
        count = int(input("Jumlah bot: ").strip())
        duration = int(input("Durasi (menit, 0 = sampai Ctrl+C): ").strip() or 0)
        if count <= 0 or duration < 0:
            raise ValueError
        return {"bot": bot, "player_count": count, "duration_minutes": duration,
                "join_delay_seconds": 4, "bots_per_process": 10,
                "description": f"{count} bot {bot} - custom"}
    except ValueError:
        print("XX Input tidak valid, memakai quick.")
        return "quick"


async def main():
    parser = argparse.ArgumentParser(description="Minecraft server stress tester")
    parser.add_argument('--config', default='config.json')
    parser.add_argument('--scenario', help='nama skenario di config.json (tanpa menu)')
    parser.add_argument('--debug', action='store_true',
                        help='bot mencetak semua paket saat login/configuration')
    args = parser.parse_args()

    print("""
===========================================
MINECRAFT SERVER PERFORMANCE TESTER
===========================================
    """)
    tester = EnhancedPerformanceTester(args.config, debug=args.debug)
    scenario = args.scenario or ask_scenario(tester)
    await tester.run_test(scenario)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
