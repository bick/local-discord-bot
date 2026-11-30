import http from "node:http";
import { Client, Events, GatewayIntentBits, MessageFlags, Partials, type Interaction } from "discord.js";
import { Cron } from "croner";
import { config, TIME_ZONE } from "./config.js";
import { prisma } from "./db.js";
import { logger } from "./logger.js";
import { alert } from "./discord/alerts.js";
import { handleRsvpButton } from "./discord/buttons.js";
import { handleGreeting } from "./discord/greetings.js";
import { handleHallOfFameReaction } from "./discord/hallOfFame.js";
import { handleForumThreadCreate, handleForumThreadDelete, handleForumThreadUpdate } from "./discord/forumEvents.js";
import { handleSpam } from "./discord/antiSpam.js";
import { handleSuggestion } from "./discord/suggestions.js";
import { addNsfwToRolePanels, handleRoleComponent } from "./discord/roles.js";
import { commandsByName } from "./discord/commands/index.js";
import { ensureBotName } from "./discord/profile.js";
import { digestJob } from "./jobs/digest.js";
import { pollJob } from "./jobs/poll.js";
import { remindersJob } from "./jobs/reminders.js";

const cfg = config(); // fail fast on bad env
if (!cfg.SEATGEEK_CLIENT_ID) logger.warn("SEATGEEK_CLIENT_ID not set; ingesting calendar feeds only");

// GuildMessages/DirectMessages are not privileged: we only get message text when the bot is mentioned or DMed.
// SPAM_READ_CONTENT opts into the privileged Message Content intent (must also be enabled in the Developer Portal).
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.DirectMessages,
    ...(cfg.SPAM_READ_CONTENT ? [GatewayIntentBits.MessageContent] : []),
  ],
  // DM channels aren't cached, so DMs arrive as partials; reactions on messages from before boot arrive as partials too.
  partials: [Partials.Channel, Partials.Message, Partials.Reaction],
});

async function onInteraction(interaction: Interaction): Promise<void> {
  try {
    if (interaction.isChatInputCommand()) {
      const command = commandsByName.get(interaction.commandName);
      if (command) await command.execute(interaction);
    } else if (interaction.isMessageComponent()) {
      const handled =
        (await handleRoleComponent(interaction)) || (interaction.isButton() && (await handleRsvpButton(interaction)));
      // Old messages can carry components we no longer handle; answer so Discord doesn't show a timeout.
      if (!handled) await interaction.reply({ content: "That button doesn't do anything anymore.", flags: MessageFlags.Ephemeral });
    }
  } catch (err) {
    logger.error({ err, interaction: interaction.id }, "interaction failed");
    if (interaction.isRepliable()) {
      const reply = { content: "Something went wrong. Try again in a bit.", flags: MessageFlags.Ephemeral } as const;
      await (interaction.deferred || interaction.replied ? interaction.followUp(reply) : interaction.reply(reply)).catch(() => undefined);
    }
    await alert(client, `Interaction error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function schedule(name: string, pattern: string, job: () => Promise<void>): Cron {
  return new Cron(pattern, { name, timezone: TIME_ZONE, protect: true }, async () => {
    try {
      await job();
    } catch (err) {
      logger.error({ err, job: name }, "job failed");
      await alert(client, `Job \`${name}\` failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

function startHealthServer(port: number): http.Server {
  return http
    .createServer((req, res) => {
      if (req.url !== "/health") {
        res.writeHead(404).end();
        return;
      }
      const ok = client.isReady();
      res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok, ping: client.ws.ping, guilds: client.guilds.cache.size }));
    })
    .listen(port, () => logger.info({ port }, "health server listening"));
}

client.once(Events.ClientReady, async (c) => {
  logger.info({ user: c.user.tag, guilds: c.guilds.cache.size }, "logged in");
  await ensureBotName(c);
  await addNsfwToRolePanels(c);
  for (const guildId of c.guilds.cache.keys()) {
    await prisma.guildSettings.upsert({ where: { guildId }, create: { guildId }, update: {} });
  }

  const jobs = [
    schedule("poll", cfg.POLL_CRON, () => pollJob(c)),
    schedule("digest", cfg.DIGEST_CRON, () => digestJob(c)),
    schedule("reminders", cfg.REMINDER_CRON, () => remindersJob(c)),
  ];
  for (const job of jobs) logger.info({ job: job.name, next: job.nextRun()?.toISOString() }, "scheduled");

  // Kick off a poll at boot so a fresh deploy has data without waiting six hours.
  void jobs[0]!.trigger();
});

client.on(Events.InteractionCreate, (i) => void onInteraction(i));
// Spam first: it marks a spammer synchronously, so the handlers below can ignore them.
client.on(Events.MessageCreate, (m) => void handleSpam(m).catch((err) => logger.warn({ err }, "spam filter failed")));
client.on(Events.MessageCreate, (m) => void handleGreeting(m).catch((err) => logger.warn({ err }, "greeting failed")));
client.on(Events.MessageCreate, (m) => void handleSuggestion(m).catch((err) => logger.warn({ err }, "suggestion votes failed")));
client.on(Events.ThreadCreate, (t, isNew) => void handleForumThreadCreate(t, isNew).catch((err) => logger.warn({ err }, "forum event failed")));
client.on(Events.ThreadUpdate, (a, b) => void handleForumThreadUpdate(a, b).catch((err) => logger.warn({ err }, "forum event update failed")));
client.on(Events.ThreadDelete, (t) => void handleForumThreadDelete(t).catch((err) => logger.warn({ err }, "forum event delete failed")));

client.on(Events.MessageReactionAdd, (r) => void handleHallOfFameReaction(r).catch((err) => logger.warn({ err }, "hall of fame failed")));

client.on(Events.GuildCreate, async (guild) => {
  await prisma.guildSettings.upsert({ where: { guildId: guild.id }, create: { guildId: guild.id }, update: {} });
  logger.info({ guildId: guild.id, name: guild.name }, "joined guild; run /setup to pick a channel");
});

client.on(Events.Error, (err) => logger.error({ err }, "discord client error"));
client.on(Events.ShardDisconnect, (_e, id) => logger.warn({ shard: id }, "gateway disconnected"));

const health = cfg.PORT ? startHealthServer(cfg.PORT) : null;

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, "shutting down");
  health?.close();
  await client.destroy();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("unhandledRejection", (err) => logger.error({ err }, "unhandled rejection"));

await client.login(cfg.DISCORD_TOKEN);
