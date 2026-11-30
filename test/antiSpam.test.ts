import { describe, expect, it } from "vitest";
import { SpamTracker, VICTORY_LINES, victoryLine, type SeenMessage } from "../src/discord/antiSpam.js";

let id = 0;
function msg(over: Partial<SeenMessage> = {}): SeenMessage {
  id += 1;
  return { guildId: "g", userId: "u", channelId: "c1", messageId: String(id), at: 0, mentions: 0, content: "", ...over };
}

describe("SpamTracker", () => {
  it("leaves normal chatter alone", () => {
    const t = new SpamTracker();
    for (let i = 0; i < 20; i++) expect(t.record(msg({ at: i * 5_000, channelId: `c${i % 2}` })).kind).toBe("ok");
  });

  it("busts a user posting in many channels within seconds, returning every message to delete", () => {
    const t = new SpamTracker();
    for (let i = 0; i < 3; i++) expect(t.record(msg({ at: i * 1_000, channelId: `c${i}` })).kind).toBe("ok");
    const v = t.record(msg({ at: 3_000, channelId: "c3" }));
    expect(v).toMatchObject({ kind: "busted", reason: "channel-hopping" });
    if (v.kind === "busted") expect(v.messages).toHaveLength(4);
  });

  it("busts flooding", () => {
    const t = new SpamTracker();
    let v;
    for (let i = 0; i < 8; i++) v = t.record(msg({ at: i * 500 }));
    expect(v).toMatchObject({ kind: "busted", reason: "flooding" });
  });

  it("busts mass mentions on the first message", () => {
    expect(new SpamTracker().record(msg({ mentions: 6 }))).toMatchObject({ kind: "busted", reason: "mass-mentions" });
  });

  it("busts copy-paste when content is available", () => {
    const t = new SpamTracker();
    t.record(msg({ at: 0, content: "FREE NITRO here: example" }));
    t.record(msg({ at: 20_000, content: "free nitro here:   example" }));
    expect(t.record(msg({ at: 40_000, content: "free nitro HERE: example" }))).toMatchObject({ kind: "busted", reason: "copy-paste" });
  });

  it("quarantines the rest of the burst instead of announcing twice, then lets them back", () => {
    const t = new SpamTracker();
    t.record(msg({ mentions: 10, at: 0 }));
    expect(t.record(msg({ at: 1_000 })).kind).toBe("quarantined");
    expect(t.isQuarantined("g", "u", 1_000)).toBe(true);
    expect(t.record(msg({ at: 11 * 60_000 })).kind).toBe("ok");
  });

  it("tracks users and servers separately", () => {
    const t = new SpamTracker();
    for (let i = 0; i < 4; i++) expect(t.record(msg({ at: i, channelId: `c${i}`, userId: `u${i}` })).kind).toBe("ok");
    for (let i = 0; i < 4; i++) expect(t.record(msg({ at: i, channelId: `c${i}`, guildId: `g${i}` })).kind).toBe("ok");
  });
});

describe("victoryLine", () => {
  it("fills in the spammer and count, and calls them a clanker", () => {
    for (let i = 0; i < VICTORY_LINES.length; i++) {
      const line = victoryLine("**spambot**", 7, () => i / VICTORY_LINES.length);
      expect(line).toContain("**spambot**");
      expect(line).not.toMatch(/\{user\}|\{n\}/);
      expect(line.length).toBeLessThan(2000);
    }
    for (const l of VICTORY_LINES) expect(l, l).toMatch(/clanker/i);
  });
});
