import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatDone } from "../src/claude/prompts.ts";
import type { JobState } from "../src/job-states.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { type StepUsage, Store, type TurnRow } from "../src/store/store.ts";
import { backToVersion4 } from "./helpers/old-schema.ts";
import { tempDir } from "./helpers/temp.ts";

const open: Store[] = [];
function memory(): Store {
  const store = new Store(":memory:");
  open.push(store);
  return store;
}
afterEach(() => {
  for (const store of open.splice(0)) store.close();
});

const usage: StepUsage = {
  step: "chat",
  model: "claude-opus-5-6",
  servedModel: "claude-opus-5-6",
  inputTokens: 2100,
  outputTokens: 90,
  cacheReadTokens: 1900,
  cacheWriteTokens: 0,
  stopReason: "end_turn",
};
const acts: ChatDone[] = [
  { do: "approve", jobId: 12, done: false, result: "Request 12 has no preview." },
  { do: "templates", jobId: null, done: true, result: "Three templates were shown." },
];
const turn = (
  chatId: number,
  at: number,
  said: string,
  extra: Partial<TurnRow> = {},
): Omit<TurnRow, "id"> => ({
  chatId,
  threadId: 0,
  userId: chatId,
  at,
  heard: "text",
  said,
  reply: `رد على ${said}`,
  acts: [],
  usage: [],
  ...extra,
});

describe("schema 4", () => {
  it("brings a database of version 3 up with its jobs intact, and it then keeps turns", async () => {
    const file = path.join(await tempDir(), "relspot.db");
    const before = new Store(file);
    const job = before.createJob({ ownerId: 5, chatId: 7, now: 1 });
    before.moveJob(job.id, "collecting", "understanding", { actor: "bot", now: 2 }, { editorText: "نص" });
    before.close();

    // The file as version 3 left it: no conversation was kept.
    const raw = new Database(file);
    backToVersion4(raw);
    raw.exec("DROP TABLE chat_turns;");
    raw.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run();
    raw.close();

    const store = new Store(file);
    open.push(store);
    expect(store.getMeta("schema_version")).toBe(String(SCHEMA_VERSION));
    expect(store.getJob(job.id)).toMatchObject({ state: "understanding", editorText: "نص", ownerId: 5 });
    expect(store.turns(7, 10)).toEqual([]);
    store.addTurn(turn(7, 100, "مرحبا"));
    expect(store.turns(7, 10).map((t) => t.said)).toEqual(["مرحبا"]);
  });
});

describe("a chat's turns", () => {
  it("come back as they went in", () => {
    const store = memory();
    const id = store.addTurn(
      turn(7, 100, "اعتمد", { userId: 9, heard: "voice", reply: "", acts, usage: [usage] }),
    );
    expect(store.turns(7, 5)).toEqual([
      {
        id,
        chatId: 7,
        threadId: 0,
        userId: 9,
        at: 100,
        heard: "voice",
        said: "اعتمد",
        reply: "",
        acts,
        usage: [usage],
      },
    ]);
  });

  it("are the chat's last ones, oldest first, and no other chat's", () => {
    const store = memory();
    store.addTurn(turn(7, 100, "أول"));
    store.addTurn(turn(8, 101, "محادثة أخرى"));
    store.addTurn(turn(7, 102, "ثانٍ"));
    store.addTurn(turn(7, 103, "ثالث"));
    expect(store.turns(7, 2).map((t) => t.said)).toEqual(["ثانٍ", "ثالث"]);
    expect(store.turns(7, 10).map((t) => t.said)).toEqual(["أول", "ثانٍ", "ثالث"]);
    expect(store.turns(8, 10).map((t) => t.said)).toEqual(["محادثة أخرى"]);
    expect(store.turns(7, 0)).toEqual([]);
    expect(store.turns(99, 10)).toEqual([]);
  });

  it("are dropped once they are older than a given time", () => {
    const store = memory();
    store.addTurn(turn(7, 100, "قديم"));
    store.addTurn(turn(8, 150, "قديم أيضًا"));
    store.addTurn(turn(7, 200, "حديث"));
    expect(store.dropTurnsBefore(200)).toBe(2);
    expect(store.turns(7, 10).map((t) => t.said)).toEqual(["حديث"]);
    expect(store.turns(8, 10)).toEqual([]);
    expect(store.dropTurnsBefore(200)).toBe(0);
  });
});

describe("listening to the jobs' moves", () => {
  it("hears a move that happened, not one that was refused, and nothing once stopped", () => {
    const store = memory();
    const heard: [number, JobState][] = [];
    const stop = store.onMove((jobId, state) => heard.push([jobId, state]));
    const { id } = store.createJob({ ownerId: 5, chatId: 5, now: 1 });
    expect(store.moveJob(id, "collecting", "understanding", { actor: "bot", now: 2 })).toBe(true);
    // The job is not at a proposal: this move is refused.
    expect(store.moveJob(id, "proposed", "preview_queued", { actor: "bot", now: 3 })).toBe(false);
    expect(heard).toEqual([[id, "understanding"]]);
    stop();
    expect(store.moveJob(id, "understanding", "proposed", { actor: "bot", now: 4 })).toBe(true);
    expect(heard).toEqual([[id, "understanding"]]);
  });

  it("goes on when a listener throws, and tells the others", () => {
    const store = memory();
    const heard: JobState[] = [];
    store.onMove(() => {
      throw new Error("a listener of the tests that fails");
    });
    store.onMove((_, state) => heard.push(state));
    const { id } = store.createJob({ ownerId: 5, chatId: 5, now: 1 });
    expect(store.moveJob(id, "collecting", "understanding", { actor: "bot", now: 2 })).toBe(true);
    expect(heard).toEqual(["understanding"]);
    expect(store.getJob(id)?.state).toBe("understanding");
  });
});
