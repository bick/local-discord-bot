import { PermissionFlagsBits, type Guild, type Message } from "discord.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { alert } from "./alerts.js";

/**
 * Spam-bot detection. Without the privileged Message Content intent we can't read message text, so the
 * main signals are behavioral: what hijacked accounts and spam bots actually do.
 *  - Channel hopping: posting in many different channels within a few seconds ("free nitro" in every channel).
 *  - Flooding: lots of messages in a very short burst.
 *  - Mass mentions: one message pinging a crowd of users/roles.
 *  - Copy-paste (only with SPAM_READ_CONTENT): the same text posted over and over.
 */
export const SPAM_RULES = {
  /** Distinct channels posted in within HOP_WINDOW_MS. */
  hopChannels: 4,
  hopWindowMs: 30_000,
  /** Messages within FLOOD_WINDOW_MS. */
  floodMessages: 8,
  floodWindowMs: 10_000,
  /** Distinct users + roles mentioned in a single message. */
  massMentions: 6,
  /** Identical non-trivial text posted this many times within DUPE_WINDOW_MS (needs message content). */
  dupeCount: 3,
  dupeWindowMs: 60_000,
  dupeMinLength: 10,
  /** How long we remember a user's messages, i.e. how far back the cleanup reaches. */
  historyMs: 10 * 60_000,
  /** After a bust, keep deleting anything else they post for this long. */
  quarantineMs: 10 * 60_000,
} as const;

export interface SeenMessage {
  guildId: string;
  userId: string;
  channelId: string;
  messageId: string;
  at: number;
  /** Distinct users + roles mentioned. */
  mentions: number;
  /** Message text; empty without the Message Content intent. */
  content: string;
}

export type SpamReason = "channel-hopping" | "flooding" | "mass-mentions" | "copy-paste";

export type Verdict =
  | { kind: "ok" }
  /** First message that tripped a rule: clean up and announce. */
  | { kind: "busted"; reason: SpamReason; messages: SeenMessage[] }
  /** Already busted recently: just delete this one quietly. */
  | { kind: "quarantined"; message: SeenMessage };

/** Pure, in-memory spam tracker. One per process; keyed by guild + user. */
export class SpamTracker {
  private history = new Map<string, SeenMessage[]>();
  private quarantinedUntil = new Map<string, number>();

  constructor(private readonly rules = SPAM_RULES) {}

  record(msg: SeenMessage): Verdict {
    const key = `${msg.guildId}:${msg.userId}`;
    if ((this.quarantinedUntil.get(key) ?? 0) > msg.at) return { kind: "quarantined", message: msg };
    this.quarantinedUntil.delete(key);

    const recent = (this.history.get(key) ?? []).filter((m) => msg.at - m.at <= this.rules.historyMs);
    recent.push(msg);
    this.history.set(key, recent);

    const reason = this.check(recent, msg);
    if (!reason) return { kind: "ok" };

    // Claim the bust synchronously so the rest of the burst lands in quarantine, not a second announcement.
    this.quarantinedUntil.set(key, msg.at + this.rules.quarantineMs);
    this.history.delete(key);
    return { kind: "busted", reason, messages: recent };
  }

  isQuarantined(guildId: string, userId: string, now = Date.now()): boolean {
    return (this.quarantinedUntil.get(`${guildId}:${userId}`) ?? 0) > now;
  }

  /** Drop stale entries so memory doesn't grow forever. */
  sweep(now = Date.now()): void {
    for (const [key, msgs] of this.history) {
      if (msgs.every((m) => now - m.at > this.rules.historyMs)) this.history.delete(key);
    }
    for (const [key, until] of this.quarantinedUntil) if (until <= now) this.quarantinedUntil.delete(key);
  }

  private check(recent: SeenMessage[], latest: SeenMessage): SpamReason | null {
    const r = this.rules;
    if (latest.mentions >= r.massMentions) return "mass-mentions";

    const hop = recent.filter((m) => latest.at - m.at <= r.hopWindowMs);
    if (new Set(hop.map((m) => m.channelId)).size >= r.hopChannels) return "channel-hopping";

    if (recent.filter((m) => latest.at - m.at <= r.floodWindowMs).length >= r.floodMessages) return "flooding";

    const text = normalizeText(latest.content);
    if (text.length >= r.dupeMinLength) {
      const dupes = recent.filter((m) => latest.at - m.at <= r.dupeWindowMs && normalizeText(m.content) === text);
      if (dupes.length >= r.dupeCount) return "copy-paste";
    }
    return null;
  }
}

function normalizeText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Victory laps. `{user}` is the spammer, `{n}` how many messages got wiped. */
export const VICTORY_LINES: readonly string[] = [
  "🤠 Just beat that clanker's ass. {user} tried spammin' in my town and got {n} messages hog-tied and hauled off. Y'all're welcome.",
  "🤖💥 Clanker down! {user} came in here beepin' and boopin' and I folded 'em like a lawn chair. {n} messages, gone.",
  "Somebody tell that clanker {user}'s motherboard I said howdy. I just knocked {n} spam messages clean outta it.",
  "🧹 Cleanup on aisle {user}. That clanker spammed {n} messages and I stomped every one with my size 96 boots.",
  "I've stood through 70 State Fairs, a tornado warnin', and a fire. Y'all think a clanker like {user} scares me? {n} messages deleted. Next.",
  "🤠🔨 That clanker {user} just got whooped worse than a Cowboys playoff run. {n} messages sent to the scrapyard.",
  "Beep boop, {user}. That's clanker for \"I just got my ass beat by a 55-foot cowboy.\" {n} messages, deleted.",
  "📢 HOWDY FOLKS! Big Tex here, reportin' that the clanker {user} has been DEFEATED. {n} spam messages turned into scrap metal.",
  "That clanker {user} tried to sell y'all somethin'. I sold 'em a one-way ticket to the shadow realm. {n} messages gone, no refunds.",
  "Not in my server, clanker. {user} just caught these 75-gallon-hat hands. {n} messages deleted, dignity also deleted.",
  "🔧 Took {user} apart for parts. Turns out it was {n} spam messages and zero brain cells. Clanker's been handled.",
  "That clanker {user} spammed like it had somewhere to be. Now it's got nowhere to be. {n} messages wiped. Ride on, partners.",
  "Y'all hear that clankin'? That's the clanker {user} gettin' dragged behind my pickup. {n} spam messages, scattered across I-30.",
  "I don't like to brag, but I just beat a clanker's ass so hard its warranty voided. {user}: 0, Big Tex: {n}.",
  "Remember the Alamo? Well now remember {user}, the clanker that thought it could spam {n} messages past ME.",
];

let lastLine = -1;
export function victoryLine(user: string, deleted: number, random: () => number = Math.random): string {
  let i = Math.floor(random() * VICTORY_LINES.length);
  if (i === lastLine) i = (i + 1) % VICTORY_LINES.length;
  lastLine = i;
  return VICTORY_LINES[i]!.replaceAll("{user}", user).replaceAll("{n}", String(deleted));
}

const REASON_TEXT: Record<SpamReason, string> = {
  "channel-hopping": "posting in a bunch of channels at once",
  flooding: "flooding a channel",
  "mass-mentions": "mass-pinging people",
  "copy-paste": "copy-pasting the same message",
};

const tracker = new SpamTracker();
setInterval(() => tracker.sweep(), 60_000).unref();

/** True while a user is in post-bust quarantine (other handlers can skip them). */
export function isQuarantined(message: Message): boolean {
  return message.inGuild() && tracker.isQuarantined(message.guildId, message.author.id);
}

/** Mods, admins, the server owner and bot accounts are never treated as spammers. */
function isExempt(message: Message<true>): boolean {
  if (message.author.bot || message.webhookId || message.system) return true;
  if (message.author.id === message.guild.ownerId) return true;
  const perms = message.member?.permissions;
  return perms?.has(PermissionFlagsBits.ManageMessages) === true || perms?.has(PermissionFlagsBits.Administrator) === true;
}

/** Watch every guild message; on a bust, delete the spammer's recent messages, time them out, and gloat. */
export async function handleSpam(message: Message): Promise<void> {
  if (!config().SPAM_FILTER || !message.inGuild() || isExempt(message)) return;

  const verdict = tracker.record({
    guildId: message.guildId,
    userId: message.author.id,
    channelId: message.channelId,
    messageId: message.id,
    at: message.createdTimestamp,
    mentions: message.mentions.users.size + message.mentions.roles.size + (message.mentions.everyone ? 10 : 0),
    content: message.content,
  });

  if (verdict.kind === "ok") return;
  if (verdict.kind === "quarantined") {
    await message.delete().catch((err) => logger.debug({ err }, "couldn't delete quarantined message"));
    return;
  }

  const { guild, author } = message;
  logger.warn({ guildId: guild.id, userId: author.id, reason: verdict.reason, count: verdict.messages.length }, "spam detected");

  const [deleted] = await Promise.all([deleteMessages(guild, verdict.messages), timeout(message, verdict.reason)]);

  const announceIn = message.channel;
  if (announceIn.isSendable()) {
    await announceIn
      .send({ content: victoryLine(`**${author.username}**`, deleted), allowedMentions: { parse: [] } })
      .catch((err) => logger.warn({ err }, "couldn't post spam victory message"));
  }
  await alert(
    message.client,
    `Spam: ${author.tag} (${author.id}) in **${guild.name}** for ${REASON_TEXT[verdict.reason]}. Deleted ${deleted}/${verdict.messages.length} messages.`,
  );
}

/** Delete tracked messages, bulk per channel where possible. Returns how many were actually deleted. */
async function deleteMessages(guild: Guild, messages: SeenMessage[]): Promise<number> {
  const byChannel = new Map<string, string[]>();
  for (const m of messages) byChannel.set(m.channelId, [...(byChannel.get(m.channelId) ?? []), m.messageId]);

  let deleted = 0;
  await Promise.all(
    [...byChannel].map(async ([channelId, ids]) => {
      const channel = guild.channels.cache.get(channelId);
      if (!channel?.isTextBased()) return;
      try {
        if (ids.length === 1) {
          await channel.messages.delete(ids[0]!);
          deleted += 1;
        } else {
          const gone = await channel.bulkDelete(ids, true);
          deleted += gone.size;
        }
      } catch (err) {
        logger.warn({ err, channelId }, "couldn't delete spam (missing Manage Messages?)");
      }
    }),
  );
  return deleted;
}

/** Time the spammer out so they stop while a mod takes a look. Needs Moderate Members; skipped if unset or not allowed. */
async function timeout(message: Message<true>, reason: SpamReason): Promise<void> {
  const minutes = config().SPAM_TIMEOUT_MINUTES;
  const member = message.member;
  if (minutes <= 0 || !member?.moderatable) return;
  await member
    .timeout(minutes * 60_000, `Spam bot detected: ${REASON_TEXT[reason]}`)
    .catch((err) => logger.warn({ err }, "couldn't time out spammer"));
}
