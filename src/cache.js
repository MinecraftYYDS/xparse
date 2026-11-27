import { mkdirSync, readdirSync, rmSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Problem } from './providers.js';

export const DAY = 86_400_000;

export class Cache {
  constructor(dir, { cap = 50_000_000_000, ttl = 14 * DAY, lease = DAY, diskFloor = 0,
    clock = Date.now } = {}) {
    this.mediaDir = join(dir, 'media');
    mkdirSync(this.mediaDir, { recursive: true });
    this.db = new DatabaseSync(join(dir, 'cache.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS posts (
        id TEXT PRIMARY KEY, payload TEXT NOT NULL, expires INTEGER NOT NULL,
        touched INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY, post TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        size INTEGER NOT NULL, format TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shares (
        token TEXT PRIMARY KEY, file TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS post_details (
        id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS parse_stats (
        id INTEGER PRIMARY KEY CHECK(id=1), total INTEGER NOT NULL,
        day TEXT NOT NULL, daily INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS files_post ON files(post);
      CREATE INDEX IF NOT EXISTS posts_expiry ON posts(expires);
      CREATE INDEX IF NOT EXISTS shares_expiry ON shares(expires);`);
    Object.assign(this, { cap, ttl, lease, diskFloor, clock, reserved: 0, active: new Map() });
    this.bytes = this.db.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM posts').get().total;
    for (const f of readdirSync(this.mediaDir)) {
      if (!this.db.prepare('SELECT 1 FROM files WHERE id=?').get(f)) {
        rmSync(this.path(f), { force: true });
      }
    }
    this.sweep();
  }

  path(id) { return join(this.mediaDir, id); }

  statsDay() { return new Date(this.clock() + 8 * 3_600_000).toISOString().slice(0, 10); }

  stats() {
    const row = this.db.prepare('SELECT total,day,daily FROM parse_stats WHERE id=1').get();
    const date = this.statsDay();
    return { cacheBytes: this.bytes, cacheLimit: this.cap, total: row?.total ?? 0,
      today: row?.day === date ? row.daily : 0, date };
  }

  countParses(count) {
    if (!count) return;
    this.db.prepare(`INSERT INTO parse_stats VALUES(1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET total=total+excluded.total, day=excluded.day,
      daily=CASE WHEN parse_stats.day=excluded.day THEN daily+excluded.daily ELSE excluded.daily END`)
      .run(count, this.statsDay(), count);
  }

  sweep() {
    this.db.prepare('DELETE FROM shares WHERE expires<=?').run(this.clock());
    this.db.prepare('DELETE FROM post_details WHERE updated<=?').run(this.clock() - this.ttl);
    for (const p of this.db.prepare('SELECT id, bytes FROM posts WHERE expires<=?').all(this.clock())) {
      this.remove(p);
    }
  }

  remove(p) {
    if (this.active.has(p.id)) return false;
    for (const f of this.db.prepare('SELECT id FROM files WHERE post=?').all(p.id)) {
      rmSync(this.path(f.id), { force: true });
    }
    this.db.prepare('DELETE FROM posts WHERE id=?').run(p.id);
    this.bytes -= p.bytes;
    return true;
  }

  reserve(bytes, exclude) {
    this.sweep();
    const fits = () => {
      const fs = statfsSync(this.mediaDir);
      return this.bytes + this.reserved + bytes <= this.cap &&
        fs.bavail * fs.bsize >= this.diskFloor + this.reserved + bytes;
    };
    if (!fits()) {
      for (const p of this.db.prepare(
        'SELECT id, bytes FROM posts WHERE pinned<=? AND id!=? ORDER BY touched ASC'
      ).all(this.clock(), exclude)) {
        this.remove(p);
        if (fits()) break;
      }
    }
    if (!fits()) throw new Problem('缓存空间不足，请稍后重试。', 507);
    this.reserved += bytes;
  }

  get(id) {
    const p = this.db.prepare('SELECT * FROM posts WHERE id=? AND expires>?').get(id, this.clock());
    if (!p) return null;
    this.db.prepare('UPDATE posts SET touched=? WHERE id=?').run(this.clock(), id);
    return JSON.parse(p.payload);
  }

  latest(id) {
    const row = this.db.prepare('SELECT id FROM posts WHERE id GLOB ? AND expires>? ORDER BY expires DESC LIMIT 1')
      .get(`${id}:*`, this.clock());
    return row ? this.get(row.id) : null;
  }

  getDetails(id) {
    const row = this.db.prepare('SELECT payload,updated FROM post_details WHERE id=?').get(id);
    return row && { ...JSON.parse(row.payload), updatedAt: row.updated };
  }

  setDetails(id, details) {
    const updatedAt = this.clock();
    this.db.prepare(`INSERT INTO post_details VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated=excluded.updated`)
      .run(id, JSON.stringify(details), updatedAt);
    return { ...details, updatedAt };
  }

  put(id, payload, files) {
    const now = this.clock();
    const bytes = files.reduce((sum, f) => sum + f.size, 0);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT INTO posts(id,payload,expires,touched,bytes) VALUES(?,?,?,?,?)')
        .run(id, JSON.stringify(payload), now + this.ttl, now, bytes);
      const insert = this.db.prepare('INSERT INTO files VALUES(?,?,?,?)');
      for (const f of files) insert.run(f.id, id, f.size, f.format);
      this.db.exec('COMMIT');
      this.bytes += bytes;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  file(id) {
    return this.db.prepare(`SELECT f.*, p.expires FROM files f JOIN posts p ON p.id=f.post
      WHERE f.id=? AND p.expires>?`).get(id, this.clock());
  }

  link(id, token) {
    const f = this.file(id);
    const end = this.clock() + this.lease;
    if (!f) throw new Problem('文件已过期，请重新解析。', 404);
    if (f.expires < end) {
      throw new Problem('这份缓存将在 24 小时内到期，暂不能签发新分享链接；仍可直接下载。', 409);
    }
    const existing = this.db.prepare(
      'SELECT token, expires FROM shares WHERE file=? AND expires>=? ORDER BY expires DESC LIMIT 1'
    ).get(id, end);
    if (existing) return existing;
    // Round up within the file lifetime so repeated requests can share one link.
    const expires = Math.min(f.expires, Math.ceil(end / 3_600_000) * 3_600_000);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT INTO shares VALUES(?,?,?)').run(token, id, expires);
      this.db.prepare('UPDATE posts SET pinned=MAX(pinned,?) WHERE id=?').run(expires, f.post);
      this.db.exec('COMMIT');
      return { token, expires };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  shared(token) {
    const s = this.db.prepare('SELECT file FROM shares WHERE token=? AND expires>?').get(token, this.clock());
    return s && this.file(s.file);
  }

  hold(post) {
    this.active.set(post, (this.active.get(post) ?? 0) + 1);
    return () => {
      const n = this.active.get(post) - 1;
      if (n) this.active.set(post, n);
      else this.active.delete(post);
    };
  }
}
