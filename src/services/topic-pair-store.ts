/** 同机双入口的配对账本。只存标识与待投递内容，投递完成即清空正文，保留回执用于去重。 */
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Side = 'host' | 'peer';
export interface Endpoint { app: string; chat: string; owner: string; users: string[] }
export interface TopicPair { host: Endpoint; peer: Endpoint; since: number }
export interface PairContent {
  type: 'text' | 'post' | 'image' | 'file' | 'interactive';
  body: string;
  files?: string[];
  surface?: 'progress' | 'instant' | 'final' | 'setup' | 'recall';
  efforts?: Record<string, string[]>;
  footer?: string;
  /** 仅记录是否提醒两侧已经绑定的群主，不传递收件人标识。 */
  mentionOwner?: true;
}
export interface Transfer {
  kind: 'user' | 'answer' | 'select'; side: Side; origin: string; anchor: string; sender?: string;
  content: PairContent;
}
export interface Pending extends Transfer { seq: number; key: string; topic: string; attempts: number; sent?: string }
export const opposite = (side: Side): Side => side === 'host' ? 'peer' : 'host';
export const digest = (s: string) => createHash('sha256').update(s).digest('hex');

/** 绑定由管理员在本机私有目录显式配置。两侧分别校验 App、群、群主和成员集合。 */
export function readTopicPair(dir: string): TopicPair | undefined {
  try {
    const file = join(dir, 'topic-pair.json'), stat = lstatSync(file);
    if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.() || stat.size > 8192) return;
    const pair: TopicPair = JSON.parse(readFileSync(file, 'utf8'));
    for (const p of [pair.host, pair.peer]) {
      if (!/^cli_[a-z0-9]+$/.test(p.app) || !/^oc_[\w-]+$/.test(p.chat) || !Array.isArray(p.users)
        || !p.users.includes(p.owner) || p.users.some(u => !/^ou_[\w-]+$/.test(u))) return;
    }
    if (pair.host.app === pair.peer.app || pair.host.chat === pair.peer.chat || !Number.isSafeInteger(pair.since)) return;
    return pair;
  } catch { return; }
}

export class TopicPairStore {
  readonly dir: string;
  readonly db: DatabaseSync;
  constructor(dataDir: string, readonly pair: TopicPair) {
    this.dir = join(dataDir, 'topic-pairs', digest(JSON.stringify(pair)));
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, 'links.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA busy_timeout=1800;
      CREATE TABLE IF NOT EXISTS anchors(side TEXT, message TEXT, topic TEXT, PRIMARY KEY(side,message));
      CREATE TABLE IF NOT EXISTS roots(topic TEXT,side TEXT,anchor TEXT, PRIMARY KEY(topic,side), UNIQUE(side,anchor));
      CREATE TABLE IF NOT EXISTS model_menu(id INTEGER PRIMARY KEY, choices TEXT);
      CREATE TABLE IF NOT EXISTS frames(key TEXT PRIMARY KEY, version TEXT);
      CREATE TABLE IF NOT EXISTS status_cards(key TEXT PRIMARY KEY, closed INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS jobs(seq INTEGER PRIMARY KEY, key TEXT UNIQUE, topic TEXT, dest TEXT,
        payload TEXT, state TEXT DEFAULT 'pending', attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0,
        sent TEXT, updated INTEGER);
      CREATE INDEX IF NOT EXISTS waiting ON jobs(dest,state,due);
      CREATE INDEX IF NOT EXISTS linked ON jobs(topic,seq);`);
  }
  /** 副端重启只恢复主端最近公布的选项，消息正文和凭据不落入菜单快照。实际切换仍走主端校验。 */
  menu(): PairContent['efforts'] {
    const raw = this.db.prepare('SELECT choices FROM model_menu WHERE id=1').get()?.choices;
    if (typeof raw === 'string') return JSON.parse(raw);
  }

  /** 主端异步探测完成后也可更新快照，无需等下一条聊天消息。 */
  saveMenu(efforts: NonNullable<PairContent['efforts']>) {
    this.db.prepare('INSERT INTO model_menu VALUES(1,?) ON CONFLICT(id) DO UPDATE SET choices=excluded.choices WHERE choices<>excluded.choices')
      .run(JSON.stringify(efforts));
  }

  topic(side: Side, message: string): string | undefined {
    return this.db.prepare('SELECT topic FROM anchors WHERE side=? AND message=?').get(side, message)?.topic as string | undefined;
  }
  root(topic: string, side: Side): string | undefined {
    return this.db.prepare('SELECT anchor FROM roots WHERE topic=? AND side=?').get(topic, side)?.anchor as string | undefined;
  }
  /** 任何一侧的根消息、用户跟帖或回复都可以定位原话题，不能改绑已有根。 */
  bind(topic: string, side: Side, anchor: string, message: string) {
    this.db.prepare('INSERT OR IGNORE INTO roots VALUES(?,?,?)').run(topic, side, anchor);
    if (this.root(topic, side) !== anchor) throw new Error('topic_root_conflict');
    for (const id of new Set([anchor, message])) {
      this.db.prepare('INSERT OR IGNORE INTO anchors VALUES(?,?,?)').run(side, id, topic);
      if (this.topic(side, id) !== topic) throw new Error('topic_message_conflict');
    }
  }
  /** 只有用户新输入可建立映射。历史会话的孤立回复和重放消息不会开启跨群同步。 */
  enqueue(event: Transfer): string | undefined {
    const { side, anchor, origin, sender } = event;
    if (!anchor || !origin || (event.kind !== 'answer' && (!sender || !this.pair[side].users.includes(sender)))) return;
    if (event.kind === 'answer' && side !== 'host' || event.kind === 'select' && side !== 'peer') return;
    const key = digest([side, event.kind, origin].join(':'));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const topic = this.topic(side, anchor) ?? (event.kind === 'user' ? digest(side + ':' + anchor) : undefined);
      if (!topic) { this.db.exec('ROLLBACK'); return; }
      this.bind(topic, side, this.root(topic, side) ?? anchor, origin);
      if (side === 'host' && event.kind === 'answer' && event.content.efforts) this.saveMenu(event.content.efforts);
      const surface = event.content.surface;
      const frame = event.kind === 'answer' && (surface === 'instant' || surface === 'setup' || surface === 'recall');
      if (frame) {
        // 只允许已识别的即时状态卡被收起；首卡、用户消息、进度和最终答复不进入此表。
        if (surface === 'instant') {
          this.db.prepare('INSERT OR IGNORE INTO status_cards(key) VALUES(?)').run(key);
          if (this.db.prepare('SELECT 1 FROM status_cards WHERE key=? AND closed=1').get(key)) {
            this.db.exec('ROLLBACK'); return;
          }
        } else if (surface === 'recall') {
          const closed = this.db.prepare('UPDATE status_cards SET closed=1 WHERE key=? AND closed=0').run(key);
          if (!closed.changes) { this.db.exec('ROLLBACK'); return; }
        }
        // 即时卡同一消息只占一行。相同内容不投递，已送达的消息 ID 用于下一帧原位更新。
        const changed = this.db.prepare(`INSERT INTO frames VALUES(?,?) ON CONFLICT(key) DO UPDATE
          SET version=excluded.version WHERE version<>excluded.version`).run(key, digest(event.content.body));
        if (!changed.changes) { this.db.exec('COMMIT'); return; }
      }
      const replace = frame ? `ON CONFLICT(key) DO UPDATE SET payload=excluded.payload,updated=excluded.updated,
        due=CASE WHEN state='pending' THEN due ELSE 0 END,
        attempts=CASE WHEN state='pending' THEN attempts ELSE 0 END,state='pending'` : '';
      const result = this.db.prepare('INSERT OR IGNORE INTO jobs(key,topic,dest,payload,updated) VALUES(?,?,?,?,?) ' + replace)
        .run(key, topic, opposite(side), JSON.stringify(event), Date.now());
      this.db.exec('COMMIT');
      return result.changes ? key : undefined;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  /** 同一组的两侧新话题共享启动配置。跟帖、其它群和未绑定的根不会重置已有选择。 */
  peerSource(app: string, chat: string, root: string) {
    const { host, peer } = this.pair;
    if (host.app !== app || host.chat !== chat) return;
    const topic = this.topic('host', root);
    if (!topic || this.root(topic, 'host') !== root) return;
    return peer.app;
  }
  /** 单话题有序，不让一个故障话题堵住别的会话。发送中崩溃沿用同一飞书 UUID。 */
  claim(side: Side, now = Date.now()): Pending | undefined {
    if (!this.db.prepare("SELECT 1 FROM jobs WHERE dest=? AND state='pending' AND due<=? LIMIT 1").get(side, now)) return;
    const row = this.db.prepare(`UPDATE jobs SET due=?,attempts=attempts+1,updated=? WHERE seq=(
      SELECT j.seq FROM jobs j WHERE j.dest=? AND j.state='pending' AND j.due<=?
      AND NOT EXISTS(SELECT 1 FROM jobs b WHERE b.topic=j.topic AND b.seq<j.seq AND b.state='pending'
        AND NOT EXISTS(SELECT 1 FROM frames f WHERE f.key=b.key))
      ORDER BY j.seq LIMIT 1) RETURNING seq,key,topic,payload,attempts,sent`).get(now + 120000, now, side, now);
    if (!row) return;
    return { ...JSON.parse(String(row.payload)), ...row };
  }
  sent(job: Pending, message: string) {
    const dest = opposite(job.side);
    this.bind(job.topic, dest, this.root(job.topic, dest) ?? message, message);
    this.db.prepare('UPDATE jobs SET sent=? WHERE seq=?').run(message, job.seq);
  }
  /** 调用模型前先持久认领。执行结果不明时保留异常状态，绝不自动重复写代码。 */
  dispatch(job: Pending): boolean {
    return !!this.db.prepare("UPDATE jobs SET state='dispatching',updated=? WHERE seq=? AND state='pending'")
      .run(Date.now(), job.seq).changes;
  }
  finish(job: Pending, ok = true) {
    if (['instant', 'setup', 'recall'].includes(job.content.surface ?? '')) {
      // 网络在途时可能收到更新。只有本次送达的版本可清空，更新版继续复用已获得的消息 ID。
      const version = digest(job.content.body);
      this.db.prepare(`UPDATE jobs SET state=CASE WHEN version=? THEN ? ELSE 'pending' END,
        payload=CASE WHEN version=? THEN NULL ELSE payload END, due=0, attempts=CASE WHEN version=? THEN attempts ELSE 0 END,
        updated=? FROM frames WHERE jobs.key=frames.key AND jobs.seq=?`)
        .run(version, ok ? 'done' : 'failed', version, version, Date.now(), job.seq);
      return;
    }
    this.db.prepare("UPDATE jobs SET state=?,payload=NULL,updated=? WHERE seq=?").run(ok ? 'done' : 'failed', Date.now(), job.seq);
  }
  retry(job: Pending) {
    if (job.attempts >= 5) return this.finish(job, false);
    this.db.prepare("UPDATE jobs SET due=? WHERE seq=? AND state='pending'").run(Date.now() + 1000 * 2 ** job.attempts, job.seq);
  }
}
