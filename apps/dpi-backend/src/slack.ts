// Personal Slack agent. A watcher polls Slack through the Roblox MCP Gateway for DMs and mentions of you, and gives each
// Slack thread (or DM) its own durable agent in the "DM-bot" session (and on-call messages in "Oncall-bot"). The agent reads Slack and saves its reply as a Slack
// draft. It has no tool that sends: you review the draft in Slack and send it yourself.
// While PagerDuty shows you on call, it also answers new human messages and high-urgency PagerDuty alerts in your
// team's on-call channel. On-call agents can also read production logs and metrics; nothing they have writes.
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { Type } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineExtension,
  defineTool,
  section,
  type Conversation,
  type ConversationId,
  type Extension,
} from "@earendil-works/pi-durable";
import type { BotId, SessionBot } from "../../dpi-sdk/src/api.js";
import { invalid, notFound } from "./errors.js";
import type { SessionRow, Store } from "./store.js";
import { PrReview, type ReviewRequest } from "./pr-review.js";

export interface SlackApi {
  /** Calls one MCP gateway tool and returns its text result; throws on a tool error. */
  call(tool: string, args: Record<string, unknown>): Promise<string>;
  listTools?(): Promise<{ name: string; description?: string }[]>;
}

export type SlackMe = { id: string; name: string };

export type SlackMessage = {
  channel: string;
  channelName: string;
  user: string;
  userName: string;
  bot: boolean;
  ts: string;
  /** Parent message of the thread this message replies in; absent for top-level messages. */
  threadTs?: string;
  /** Reply count of the thread this top-level message starts (slack_read_channel only). */
  replies?: number;
  time: string;
  permalink: string;
  text: string;
};

/** The Slack thread (or DM) a conversation answers, and every draft it saved. */
export const SlackThread = defineDoc<{
  channel: string;
  channelName: string;
  threadTs: string | null;
  drafts: { at: number; text: string; status: "saved" | "not_saved"; note?: string }[];
}>({
  kind: "slack.thread",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  checkpointWhen: () => false,
  initial: () => ({ channel: "", channelName: "", threadTs: null, drafts: [] }),
});

const EXCHANGE = "https://llm-gateway.simulprod.com/sapi-authorization/v1/lca/ghe-exchange?aud=rbx.prod.mcp-gateway";

export function run(
  cmd: string,
  args: string[],
  opts: { env?: Record<string, string>; input?: string; cwd?: string; timeoutMs?: number } = {},
) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { env: { ...process.env, ...opts.env }, cwd: opts.cwd, timeout: opts.timeoutMs ?? 90_000, maxBuffer: 64 << 20 },
      (err, stdout, stderr) =>
        err ? reject(Error(`${cmd} ${args[0] ?? ""} failed: ${(stderr || err.message).trim().slice(0, 300)}`)) : resolve(stdout),
    );
    child.stdin?.end(opts.input ?? "");
  });
}

/** A tool's own error answer: retrying or minting a new token does not help. */
class GatewayToolError extends Error {}

const lca = { token: "", mintedAt: 0 };

/** An LCA token for the MCP gateway, exchanged from this machine's github.rbx.com login and shared by every server. */
async function gatewayToken() {
  if (lca.token && Date.now() - lca.mintedAt < 15 * 60_000) return lca.token;
  const ghe = (await run("gh", ["auth", "token", "--hostname", "github.rbx.com"])).trim();
  // The header comes from stdin so the GitHub token never shows in the process list.
  const body = await run("curl", ["-fsS", "--max-time", "30", "-H", "@-", EXCHANGE], {
    input: `Authorization: Bearer ${ghe}\n`,
  });
  Object.assign(lca, { token: (JSON.parse(body) as { token: string }).token, mintedAt: Date.now() });
  return lca.token;
}

/**
 * One MCP gateway server through the `mcp-gateway` CLI (`gh auth login --hostname github.rbx.com` must have run).
 * curl and the CLI honour HTTPS_PROXY, which devspace services need. Rate limits are retried after a pause.
 */
export function gatewayClient(server: string, bin = process.env.DPI_SLACK_MCP_GATEWAY || "mcp-gateway"): SlackApi {
  const cli = async (args: string[]) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await run(bin, ["-o", "json", ...args], {
          env: { MCP_GATEWAY_TOKEN: await gatewayToken(), MCP_GW_SERVER: server },
        });
      } catch (e) {
        if (attempt >= 2 || /Too Many Requests|\b429\b/.test(String(e))) throw e;
        lca.token = "";
      }
    }
  };
  return {
    async call(tool, args) {
      const out = JSON.parse(await cli(["call", tool, JSON.stringify(args)])) as {
        content?: { text?: string }[];
        isError?: boolean;
      };
      const text = (out.content ?? []).map((c) => c.text ?? "").join("");
      if (out.isError) throw new GatewayToolError(text.slice(0, 500) || `${tool} failed`);
      return text;
    },
    async listTools() {
      return JSON.parse(await cli(["list-tools"])) as { name: string; description?: string }[];
    },
  };
}

export const gatewaySlack = () => gatewayClient("slack");

/** Slack MCP results are JSON with the markdown under `results`, `result` or `messages`. */
export function unwrap(text: string): string {
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    const body = [v.results, v.result, v.messages].find((x) => typeof x === "string");
    return typeof body === "string" ? body : text;
  } catch {
    return text;
  }
}

function messageText(block: string) {
  const start = block.indexOf("\nText:");
  if (start < 0) return "";
  const rest = block.slice(start + "\nText:".length);
  const ends = ["\nContext before:", "\nContext after:", "\n---"].map((m) => rest.indexOf(m)).filter((i) => i >= 0);
  return rest.slice(0, ends.length ? Math.min(...ends) : undefined).trim();
}

/** The messages of a slack_search_public_and_private result. */
export function parseSearch(text: string): SlackMessage[] {
  return unwrap(text)
    .split(/^### Result \d+ of \d+[ \t]*$/m)
    .slice(1)
    .flatMap((block) => {
      const channel = block.match(/^Channel: (.*) \(ID: (\w+)\)/m);
      const from = block.match(/^From: (.*?) \(ID: (\w+)\)(.*)$/m);
      const ts = block.match(/^Message_ts: ([\d.]+)/m)?.[1];
      if (!channel || !from || !ts) return [];
      const permalink = block.match(/^Permalink: \[link\]\((.*?)\)/m)?.[1] ?? "";
      const threadTs = permalink.match(/[?&]thread_ts=([\d.]+)/)?.[1];
      return [
        {
          channel: channel[2],
          channelName: channel[1].trim(),
          user: from[2],
          userName: from[1].replace(/\s*<[^>]*>/, "").trim() || from[2],
          bot: from[3].includes("[BOT]"),
          ts,
          ...(threadTs && threadTs !== ts ? { threadTs } : {}),
          time: block.match(/^Time: (.+)$/m)?.[1]?.trim() ?? "",
          permalink,
          text: messageText(block),
        },
      ];
    });
}

/** The top-level messages of a slack_read_channel result. */
export function parseChannel(text: string, channel: string): SlackMessage[] {
  const body = unwrap(text);
  const channelName = body.match(/^Channel: (\S+)/m)?.[1] ?? channel;
  return body
    .split(/^=== Message from /m)
    .slice(1)
    .flatMap((block) => {
      const head = block.match(/^(.*?) \((\w+)\) at (.+?) ===/);
      const ts = block.match(/^Message TS: ([\d.]+)/m)?.[1];
      if (!head || !ts) return [];
      const email = head[1].match(/<([^>]*)>/)?.[1] ?? "";
      const after = block.slice(block.indexOf("\n", block.indexOf("Message TS:")) + 1);
      return [
        {
          channel,
          channelName,
          user: head[2],
          userName: head[1].replace(/\s*<[^>]*>/, "").trim() || head[2],
          bot: head[2].startsWith("B") || email.endsWith("@slack-bots.com"),
          ts,
          time: head[3].trim(),
          permalink: "",
          text: after.split(/\n(?:Reactions|Files|Thread): /)[0].trim(),
          ...(/^Thread: (\d+) repl/m.test(block) ? { replies: Number(block.match(/^Thread: (\d+) repl/m)![1]) } : {}),
        },
      ];
    });
}

/** The parent and replies of a slack_read_thread result: `=== THREAD PARENT MESSAGE ===`, then `--- Reply N of M ---` blocks. */
export function parseThread(text: string, channel: string): SlackMessage[] {
  return unwrap(text)
    .split(/^(?:=== THREAD PARENT MESSAGE ===|--- Reply \d+ of \d+ ---)\s*$/m)
    .slice(1)
    .flatMap((block) => {
      const from = block.match(/^From: (.*?) \((\w+)\)\s*$/m);
      const ts = block.match(/^Message TS: ([\d.]+)/m)?.[1];
      if (!from || !ts) return [];
      const email = from[1].match(/<([^>]*)>/)?.[1] ?? "";
      const after = block.slice(block.indexOf("\n", block.indexOf("Message TS:")) + 1);
      return [
        {
          channel,
          channelName: "",
          user: from[2],
          userName: from[1].replace(/\s*<[^>]*>/, "").trim() || from[2],
          bot: from[2].startsWith("B") || email.endsWith("@slack-bots.com"),
          ts,
          time: block.match(/^Time: (.+)$/m)?.[1]?.trim() ?? "",
          permalink: "",
          text: after.split(/\n=== THREAD REPLIES|\n(?:Reactions|Files): /)[0].trim(),
        },
      ];
    });
}

export const isHighUrgencyAlert = (m: SlackMessage) =>
  m.bot && m.userName === "PagerDuty" && /\*Urgency:\*\s*High\b/i.test(m.text);

const isDirect = (m: SlackMessage) => m.channelName === "DM" || m.channelName === "Group DM";

const READ_TOOLS = [
  "slack_read_thread",
  "slack_read_channel",
  "slack_read_user_profile",
  "slack_search_public_and_private",
  "slack_search_users",
  "slack_search_channels",
] as const;

/** slack_read and draft_reply, which every Slack-facing agent uses. */
export function slackTools(slack: SlackApi, me: SlackMe) {
  const read = defineTool({
    name: "slack_read",
    description:
      "Read Slack. Read only. `tool` picks the Slack tool and `args` are its arguments: slack_read_thread {channel_id, message_ts} (the thread's parent ts), slack_read_channel {channel_id, limit}, slack_read_user_profile {user_id}, slack_search_public_and_private {keywords: [...], filters: \"in:<#C123> from:<@U123> after:YYYY-MM-DD\", natural_language_query: \"\"}, slack_search_users {query}, slack_search_channels {query}.",
    parameters: Type.Object({
      tool: Type.Union(READ_TOOLS.map((t) => Type.Literal(t))),
      args: Type.Record(Type.String(), Type.Unknown()),
    }),
    replay: "safe",
    execute: async (a) => ({
      output: [{ type: "text", text: unwrap(await slack.call(a.tool, a.args)).slice(0, 60_000) }],
    }),
  });
  // No replay policy: a crash mid-call returns an interrupted result instead of saving a second draft.
  const draft = defineTool({
    name: "draft_reply",
    description:
      "Save your reply as a Slack draft in this conversation's Slack thread or DM. It never sends: the user reviews the draft in Slack and sends it. Slack keeps one draft per channel, so when one already exists the text is kept here instead.",
    parameters: Type.Object({ text: Type.String({ description: "The reply, in Slack markdown." }) }),
    execute: async (a, api, ctx) => {
      const thread = await api.snapshot(SlackThread, api.conversationId, ctx);
      if (!thread?.channel) throw Error("This conversation has no Slack thread");
      let note: string | undefined;
      try {
        await slack.call("slack_send_message_draft", {
          channel_id: thread.channel,
          message: a.text,
          ...(thread.threadTs ? { thread_ts: thread.threadTs } : {}),
        });
      } catch (e) {
        note = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      }
      await api.commit(async (tx) => {
        (await tx.doc(SlackThread, api.conversationId)).drafts.push({
          at: Date.now(),
          text: a.text,
          status: note ? "not_saved" : "saved",
          ...(note ? { note } : {}),
        });
      }, ctx);
      return {
        output: [
          {
            type: "text",
            text: note
              ? `Slack did not save the draft (${note}). The text is kept in this conversation for ${me.name} to copy.`
              : `Draft saved in Slack (${thread.channelName}). ${me.name} reviews and sends it.`,
          },
        ],
      };
    },
  });
  return [read, draft] as const;
}

export function slackExtension(slack: SlackApi, me: SlackMe): Extension {
  return defineExtension({
    name: "slack",
    tools: [...slackTools(slack, me)],
    sections: [
      section(
        "slack",
        () =>
          `You draft Slack replies for ${me.name} (Slack user ${me.id}). You never send: draft_reply saves a draft that ${me.name} reviews and sends. Each new message in this thread or DM arrives as its own request.
For each message:
1. Read the context with slack_read: the whole thread (slack_read_thread with the thread's parent ts) or the recent DM history (slack_read_channel).
2. Decide whether ${me.name} needs to reply. No reply is needed for FYIs, automated notices, thanks, or when ${me.name} already answered after this message. Then do not draft; say why in one line.
3. Otherwise call draft_reply once, in ${me.name}'s voice: short, direct, specific, no filler greeting. Use only facts from Slack. Never invent commitments, dates or numbers; when a fact is missing, draft a short holding reply or a clarifying question.
End with one line: what you drafted or why you did not.`,
        { tag: false },
      ),
    ],
  });
}

/** Gateway tools an on-call agent may call. Only tools that read: Sentry's create, update and Seer tools are left out. */
export const PROD_TOOLS = {
  logs: ["search_logs", "aggregate_logs", "get_data_view_fields", "get_log_entry", "analyze_field", "query_with_lucene", "list_data_views", "get_log_patterns"],
  grafana: ["search_dashboards", "list_alert_rules", "export_dashboard", "get_dashboard_panel", "list_datasources", "get_datasource", "list_folders", "get_alert_rule", "get_dashboard"],
  victoriametrics: ["list_label_values", "query", "list_clusters", "query_range", "list_labels"],
  sentry: ["whoami", "find_organizations", "find_teams", "find_projects", "find_releases", "get_issue_tag_values", "get_replay_details", "search_events", "find_dsns", "search_docs", "get_doc", "search_issues", "search_issue_events", "get_profile_details", "get_sentry_resource"],
} as const;
type ProdServer = keyof typeof PROD_TOOLS;

export function oncallExtension(gateway: (server: ProdServer) => SlackApi, me: SlackMe, channel: string): Extension {
  const servers = Object.keys(PROD_TOOLS) as ProdServer[];
  const prodRead = defineTool({
    name: "prod_read",
    description:
      "Read production logs (logs: Kibana), dashboards and alert rules (grafana), metrics (victoriametrics: PromQL) and errors (sentry). Read only. Without `tool`, lists the server's tools with their arguments; call that first. Time bounds in args are UTC.",
    parameters: Type.Object({
      server: Type.Union(servers.map((s) => Type.Literal(s))),
      tool: Type.Optional(Type.String()),
      args: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    }),
    replay: "safe",
    execute: async (a) => {
      const allowed: readonly string[] = PROD_TOOLS[a.server];
      const client = gateway(a.server);
      if (!a.tool) {
        const tools = (await client.listTools?.()) ?? [];
        const text = tools
          .filter((t) => allowed.includes(t.name))
          .map((t) => `## ${t.name}\n${t.description ?? ""}`)
          .join("\n\n");
        return { output: [{ type: "text", text: text.slice(0, 60_000) || "No tools" }] };
      }
      if (!allowed.includes(a.tool))
        throw Error(`${a.server} ${a.tool} is not allowed. Read-only tools: ${allowed.join(", ")}`);
      return { output: [{ type: "text", text: (await client.call(a.tool, a.args ?? {})).slice(0, 60_000) }] };
    },
  });
  return defineExtension({
    name: "oncall",
    tools: [prodRead],
    sections: [
      section(
        "oncall",
        () =>
          `${me.name} is on call, and you are their on-call assistant for the team channel <#${channel}>. You cannot acknowledge, resolve, silence or change anything, and you never claim you did.
For a high-urgency PagerDuty alert:
1. Read the alert and its thread (slack_read_thread with the alert's ts). If someone already explained or handled it, do not draft; say so in one line.
2. Find what fired and since when: the Grafana alert rule, its metric (victoriametrics query_range), error logs (logs), and Sentry issues for the service. Call prod_read without a tool to learn a server's arguments. Query bounds are UTC; write times in Pacific time with PT.
3. Look for earlier alerts with the same name in the channel (slack_read search, filters "in:<#${channel}>") and how they were resolved.
4. Call draft_reply once in the alert thread, at most 12 lines: what fired and when, current state, impact, the likely cause with evidence (numbers, links), similar earlier alerts, and a suggested next step. Say what you did not verify.
For a human message in the channel: answer or triage it, with the same tools when production data helps, then draft the reply.`,
        { tag: false },
      ),
    ],
  });
}

/** Whether `name` is on call in a PagerDuty escalation policy, through the read-only PagerDuty skill CLI. */
export function pagerdutyOnCall(cli: string, policy: string, name: () => string) {
  return async () => {
    const out = await run("uv", ["run", "--quiet", cli, "oncalls", "--policy", policy], { cwd: tmpdir() });
    return out.split("\n").some((line) => line.startsWith(`${name()}  level=`));
  };
}

/** Pacific date `days` ago as YYYY-MM-DD, the timezone Slack search dates use for this account. */
const pacificDay = (days: number) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(Date.now() - days * 86_400_000);

type Kind = "direct" | "oncall" | "alert";

type RemoteRequest = { ts: string; sessionId: string; submissionId: number; target: string; threadTs: string | null };

const prompt = (m: SlackMessage, kind: Kind) =>
  [
    kind === "alert"
      ? `New high-urgency PagerDuty alert in ${m.channelName} (${m.channel}) at ${m.time}. Triage it.`
      : kind === "oncall"
        ? `New message in the on-call channel from ${m.userName} (${m.user}) in ${m.channelName} (${m.channel}) at ${m.time}.`
        : `New Slack ${isDirect(m) ? "message" : "mention"} from ${m.userName} (${m.user}) in ${m.channelName} (${m.channel}) at ${m.time}.`,
    `message_ts ${m.ts}${m.threadTs ? `, a reply in the thread with parent ts ${m.threadTs}` : ""}. ${m.permalink}`,
    "",
    m.text || "(No text in the search result. Read the message in Slack.)",
  ].join("\n");

export class SlackWatcher {
  private timer?: NodeJS.Timeout;
  private polling = false;
  private onCall = { active: false, checkedAt: 0 };
  private oncallTimer?: NodeJS.Timeout;
  private oncallPolling = false;
  private remoteTimer?: NodeJS.Timeout;
  private remotePolling = false;
  private stopped = false;
  private reviewsMigrated = false;
  private identifying?: Promise<void>;
  /** Until then the remote channel is polled every 30 s; each message of yours extends it. */
  private activeUntil = 0;
  private readonly waits = new AbortController();
  private readonly posting = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly slack: SlackApi,
    private readonly extension: Extension,
    private readonly me: SlackMe,
    private readonly options: {
      pollMs: number;
      ignore: ReadonlySet<string>;
      oncall?: { channel: string; extension: Extension; active: () => Promise<boolean>; pollMs?: number };
      /** `extension` is the review agents' extension; `start` gives thread agents start_pr_review. */
      review?: {
        extension: Extension;
        start: Extension;
        author: (pr: ReviewRequest["pr"]) => Promise<string>;
      };
      /** Your own messages in `channel` drive agents in `session` (or `@session/agent`); answers are posted there only. */
      remote?: { channel: string; session: string; pollMs?: number };
    },
  ) {
    store.catalog.exec(`CREATE TABLE IF NOT EXISTS slack_threads(sessionId TEXT NOT NULL,key TEXT NOT NULL,conversationId INTEGER NOT NULL,PRIMARY KEY(sessionId,key));
      CREATE TABLE IF NOT EXISTS slack_seen(key TEXT PRIMARY KEY,at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pr_reviews(sessionId TEXT NOT NULL,key TEXT NOT NULL,conversationId INTEGER NOT NULL,PRIMARY KEY(sessionId,key));
      CREATE TABLE IF NOT EXISTS slack_remote(ts TEXT PRIMARY KEY,sessionId TEXT NOT NULL,submissionId INTEGER NOT NULL,target TEXT NOT NULL,posted INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS remote_threads(threadTs TEXT PRIMARY KEY,sessionId TEXT NOT NULL,conversationId INTEGER NOT NULL,target TEXT NOT NULL,owned INTEGER NOT NULL,replies INTEGER NOT NULL,lastAt INTEGER NOT NULL,archived INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS remote_posts(ts TEXT PRIMARY KEY);`);
    if (!(store.catalog.prepare("PRAGMA table_info(slack_remote)").all() as { name: string }[]).some((c) => c.name === "threadTs"))
      store.catalog.exec("ALTER TABLE slack_remote ADD COLUMN threadTs TEXT");
    if (!(store.catalog.prepare("PRAGMA table_info(slack_threads)").all() as { name: string }[]).some((c) => c.name === "lastAt"))
      store.catalog.exec("ALTER TABLE slack_threads ADD COLUMN lastAt INTEGER NOT NULL DEFAULT 0");
    store.botOf = (row) => this.botForSession(row);
  }

  botEnabled(id: BotId) {
    return this.meta(`bot_${id}`) !== "0";
  }

  private botConfigured(id: BotId) {
    if (id === "dm") return true;
    if (id === "pr") return !!this.options.review;
    if (id === "oncall") return !!this.options.oncall;
    return !!this.options.remote;
  }

  botForSession(row: SessionRow): SessionBot | undefined {
    if (this.meta("slack_session") === row.id) return { id: "dm", enabled: this.botEnabled("dm") };
    if (this.options.review && this.meta("pr_session") === row.id) return { id: "pr", enabled: this.botEnabled("pr") };
    if (this.options.oncall && this.meta("oncall_session") === row.id)
      return { id: "oncall", enabled: this.botEnabled("oncall") };
    if (this.options.remote && row.name.toLowerCase() === this.options.remote.session.toLowerCase())
      return { id: "remote", enabled: this.botEnabled("remote") };
    return undefined;
  }

  setBot(rawId: string, enabled: boolean): SessionBot {
    if (!["dm", "pr", "oncall", "remote"].includes(rawId)) throw invalid(`Unknown bot "${rawId}"`);
    const id = rawId as BotId;
    if (!this.botConfigured(id)) throw notFound(`Bot "${id}" is not configured on this device`);
    const was = this.botEnabled(id);
    this.setMeta(`bot_${id}`, enabled ? "1" : "0");
    // Re-enabling starts fresh from now so messages sent while paused do not burst drafts.
    if (!was && enabled) {
      const now = String(Date.now() / 1000);
      if (id === "dm") this.setMeta("slack_since", now);
      else if (id === "oncall") this.setMeta("slack_oncall_since", now);
      else if (id === "remote") this.setMeta("slack_remote_since", now);
    }
    console.log(`[slack] bot ${id}: ${enabled ? "on" : "off"}`);
    this.store.notify();
    return { id, enabled };
  }

  start() {
    this.timer = setInterval(() => void this.pollMain(), this.options.pollMs);
    if (this.options.oncall) {
      this.oncallTimer = setInterval(
        () => void this.pollOnCallSafe(),
        this.options.oncall.pollMs ?? this.options.pollMs,
      );
    }
    void this.pollMain().then(() => {
      void this.pollOnCallSafe();
      void this.remoteLoop();
    });
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.oncallTimer);
    clearTimeout(this.remoteTimer);
    this.waits.abort();
  }

  /** The remote channel has its own loop, so it never waits behind the DM, mention and on-call searches. */
  private async remoteLoop() {
    if (this.stopped || !this.options.remote) return;
    await this.pollRemoteSafe();
    if (this.stopped) return;
    const fast = Date.now() < this.activeUntil;
    const idleMs = this.options.remote.pollMs ?? this.options.pollMs;
    this.remoteTimer = setTimeout(() => void this.remoteLoop(), fast ? 30_000 : idleMs);
  }

  private async pollOnCallSafe() {
    if (this.oncallPolling || !this.options.oncall || !this.botEnabled("oncall")) return;
    this.oncallPolling = true;
    try {
      await this.ensureIdentified();
      await this.pollOnCall();
      await this.pruneThreads();
    } catch (e) {
      console.error("[slack] oncall:", e instanceof Error ? e.message : e);
    } finally {
      this.oncallPolling = false;
    }
  }

  private async pollRemoteSafe() {
    if (this.remotePolling || !this.options.remote || !this.botEnabled("remote")) return;
    this.remotePolling = true;
    try {
      await this.ensureIdentified();
      await this.pollRemote();
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      if (/Too Many Requests|\b429\b/.test(text)) this.activeUntil = 0;
      console.error("[slack] remote:", text);
    } finally {
      this.remotePolling = false;
    }
  }

  private async ensureIdentified() {
    if (this.me.id) return;
    this.identifying ??= this.identify().finally(() => {
      this.identifying = undefined;
    });
    await this.identifying;
  }

  private meta(key: string) {
    return (this.store.catalog.prepare("SELECT value FROM meta WHERE key=?").get(key) as { value: string } | undefined)
      ?.value;
  }

  private setMeta(key: string, value: string) {
    this.store.catalog.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(key, value);
  }

  private async identify() {
    const profile = unwrap(await this.slack.call("slack_read_user_profile", {}));
    const id = profile.match(/^User ID: (\S+)/m)?.[1];
    if (!id) throw Error("The Slack profile has no user id");
    this.me.id = id;
    this.me.name = profile.match(/^Real Name: (.+)$/m)?.[1]?.trim() || id;
    // Only messages after the watcher first ran get drafts; older ones are history, not work.
    if (!this.meta("slack_since")) this.setMeta("slack_since", String(Date.now() / 1000));
    console.log(`[slack] watching DMs and mentions of ${this.me.name} (${id}) every ${this.options.pollMs / 1000}s`);
  }

  /** One pass of everything: the DM, mention, on-call and remote loops. */
  async poll() {
    await this.pollMain();
    await this.pollOnCallSafe();
    await this.pollRemoteSafe();
  }

  private async pollMain() {
    if (this.polling || !this.botEnabled("dm")) return;
    this.polling = true;
    try {
      await this.ensureIdentified();
      await this.migrateReviews();
      const search = async (keywords: string[], filters: string) =>
        parseSearch(
          await this.slack.call("slack_search_public_and_private", {
            keywords,
            filters,
            natural_language_query: "",
            sort: "timestamp",
            sort_dir: "desc",
            include_context: false,
            limit: 20,
          }),
        );
      const mention = `<@${this.me.id}>`;
      const found = (
        await Promise.all([
          search([], `to:${mention} after:${pacificDay(2)}`),
          search([mention], `after:${pacificDay(2)}`),
        ])
      ).flat();
      const since = Number(this.meta("slack_since"));
      for (const m of found.sort((a, b) => Number(a.ts) - Number(b.ts))) {
        if (Number(m.ts) <= since || m.bot || m.user === this.me.id) continue;
        if (this.options.ignore.has(m.channel) || this.options.ignore.has(m.user)) continue;
        await this.once(m, "direct");
      }
      await this.pruneThreads();
    } catch (e) {
      console.error("[slack]", e instanceof Error ? e.message : e);
    } finally {
      this.polling = false;
    }
  }

  /** Waits for one remote request and posts its answer the moment it is done; a poll posts it after a restart. */
  private async awaitAnswer(ts: string) {
    while (!this.stopped) {
      const r = this.store.catalog.prepare("SELECT * FROM slack_remote WHERE ts=? AND posted=0").get(ts) as RemoteRequest | undefined;
      const row = r && this.store.list().find((s) => s.id === r.sessionId);
      if (!r || !row) return;
      const result = await this.store
        .settled(this.store.harness(row), r.submissionId, 300_000, this.waits.signal)
        .catch(() => undefined);
      if (!result) return;
      if (result.status === "done" || result.status === "unanswered") return this.finish(r, result);
    }
  }

  private async finish(r: RemoteRequest, result: Awaited<ReturnType<Store["settled"]>> | undefined) {
    if (this.posting.has(r.ts)) return;
    this.posting.add(r.ts);
    try {
      if (!this.store.catalog.prepare("SELECT 1 FROM slack_remote WHERE ts=? AND posted=0").get(r.ts)) return;
      const body =
        result?.status === "done"
          ? result.answer.text || "(Done, with no text answer.)"
          : `Not answered: ${result?.status === "unanswered" ? result.reason : "the session is gone"}`;
      await this.post(`${body}\n\n----`, r.threadTs ?? r.ts);
      this.store.catalog.prepare("UPDATE slack_remote SET posted=1 WHERE ts=?").run(r.ts);
    } finally {
      this.posting.delete(r.ts);
    }
  }

  /** Posts in the remote channel's thread and remembers the post, so a later thread read skips it. */
  private async post(text: string, threadTs: string) {
    const out = await this.slack.call("slack_send_message", {
      channel_id: this.options.remote!.channel,
      message: text.length > 3800 ? `${text.slice(0, 3800)}\n… (cut; the full answer is in the hub)` : text,
      thread_ts: threadTs,
    });
    const link = out.match(/\/p(\d{10})(\d{6})/);
    const ts = out.match(/"(?:message_)?ts"\s*:\s*"(\d+\.\d+)"/)?.[1] ?? (link ? `${link[1]}.${link[2]}` : undefined);
    if (ts) this.store.catalog.prepare("INSERT OR IGNORE INTO remote_posts VALUES(?)").run(ts);
    this.store.catalog.prepare("UPDATE remote_threads SET replies=replies+1 WHERE threadTs=?").run(threadTs);
  }

  /**
   * Posts show as you, so a thread read skips them by the ts recorded when posting, or by their shape when that is
   * missing: the working note, or a `----` line, which ends every answer.
   */
  private isOwnPost(m: SlackMessage) {
    const clean = m.text.replace(/^> ?/gm, "");
    return (
      !!this.store.catalog.prepare("SELECT 1 FROM remote_posts WHERE ts=?").get(m.ts) ||
      /^_?Working on it \(.+\)_?$/m.test(clean) ||
      /^----$/m.test(clean) ||
      /^Not (?:sent|answered): /m.test(clean) ||
      clean.includes("… (cut; the full answer is in the hub)")
    );
  }

  /**
   * Remote control. A new top-level message of yours starts a new agent (or goes to `@session/agent`) that owns the
   * thread; your replies in that thread go to the same agent, so the thread is its whole context. Agents this created
   * are archived after 7 idle days; a reply in their thread brings them back.
   */
  private async pollRemote() {
    const remote = this.options.remote;
    if (!remote) return;
    const db = this.store.catalog;
    let since = Number(this.meta("slack_remote_since"));
    if (!since) this.setMeta("slack_remote_since", String((since = Date.now() / 1000)));
    const seen = (ts: string) => !!db.prepare("SELECT 1 FROM slack_remote WHERE ts=?").get(ts);
    const mine = (m: SlackMessage) => Number(m.ts) > since && !m.bot && m.user === this.me.id && !seen(m.ts);
    const strip = (text: string) =>
      text
        .replace(/^> ?/gm, "")
        .replace(new RegExp(`^\\s*<@${this.me.id}(\\|[^>]*)?>\\s*`), "")
        .trim();
    type Thread = { threadTs: string; sessionId: string; conversationId: number; target: string; replies: number };
    const thread = (ts: string) => db.prepare("SELECT * FROM remote_threads WHERE threadTs=?").get(ts) as Thread | undefined;

    const deliver = async (t: Thread, ts: string, content: string) => {
      const row = this.store.list().find((r) => r.id === t.sessionId);
      const c = row && (await this.store.harness(row).conversation(t.conversationId as ConversationId, ctx));
      if (!row || !c) {
        db.prepare("INSERT INTO slack_remote(ts,sessionId,submissionId,target,posted,threadTs) VALUES(?,?,?,?,1,?)").run(ts, "", 0, t.target, t.threadTs);
        return this.post(`Not sent: ${t.target} is gone. Start a new thread.\n----`, t.threadTs);
      }
      const submission = await this.store.send(c, { content, requestId: `slack-remote:${remote.channel}:${ts}` });
      this.store.unarchiveAgent(row, c.id as number);
      db.prepare("INSERT INTO slack_remote(ts,sessionId,submissionId,target,posted,threadTs) VALUES(?,?,?,?,0,?)").run(ts, row.id, submission.id as number, t.target, t.threadTs);
      db.prepare("UPDATE remote_threads SET lastAt=?,archived=0 WHERE threadTs=?").run(Date.now(), t.threadTs);
      this.activeUntil = Date.now() + 3 * 60_000;
      await this.post(`_Working on it (${t.target} on ${this.store.name})_`, t.threadTs).catch((e) =>
        console.error("[slack] remote note:", e instanceof Error ? e.message : e),
      );
      void this.awaitAnswer(ts);
    };
    const medium = async (row: SessionRow, id: number) =>
      this.store.configure(row, (await this.store.resolveAgent(row.id, String(id))).c, { thinkingLevel: "medium" });

    // Search uses Slack's separate search quota instead of the tighter channel-history quota, and includes thread replies.
    const found = parseSearch(
      await this.slack.call("slack_search_public_and_private", {
        keywords: [],
        filters: `in:<#${remote.channel}> from:<@${this.me.id}>`,
        natural_language_query: "",
        sort: "timestamp",
        sort_dir: "desc",
        include_context: false,
        limit: 20,
      }),
    );
    for (const m of found.sort((a, b) => Number(a.ts) - Number(b.ts))) {
      if (m.channel !== remote.channel || !mine(m) || this.isOwnPost(m)) continue;
      const text = strip(m.text);
      if (!text) continue;
      if (m.threadTs) {
        const t = thread(m.threadTs);
        if (t) await deliver(t, m.ts, text);
        continue;
      }
      const routed = text.match(/^@([^\s/]+)\/(\S+)\s*([\s\S]*)$/);
      const content = routed ? routed[3] : text;
      if (!content.trim()) continue;
      try {
        const row = this.store.resolveSession(routed ? routed[1] : remote.session);
        let owned = 1;
        let id: number;
        if (routed) {
          id = await this.store
            .resolveAgent(row.id, routed[2])
            .then((r) => ((owned = 0), r.c.id as number))
            .catch(async (e) => {
              if ((e as { code?: string }).code !== "not_found") throw e;
              const created = (await this.store.createAgent(row, { name: routed[2] })).id;
              await medium(row, created);
              return created;
            });
        } else {
          id = (await this.store.createAgent(row, {})).id;
          this.store.setAgentName(row, id, `pb · ${content.split("\n")[0].trim().slice(0, 40)}`);
          await medium(row, id);
        }
        const name = (await this.store.agents(row)).find((a) => a.id === id)?.name ?? `#${id}`;
        db.prepare("INSERT OR REPLACE INTO remote_threads VALUES(?,?,?,?,?,?,?,0)").run(m.ts, row.id, id, `${row.name}/${name}`, owned, 0, Date.now());
        await deliver(thread(m.ts)!, m.ts, content);
      } catch (e) {
        db.prepare("INSERT INTO slack_remote(ts,sessionId,submissionId,target,posted,threadTs) VALUES(?,?,?,?,1,?)").run(m.ts, "", 0, "", m.ts);
        await this.post(`Not sent: ${e instanceof Error ? e.message : e}\n----`, m.ts);
      }
    }

    for (const r of db.prepare("SELECT * FROM slack_remote WHERE posted=0").all() as RemoteRequest[]) {
      const row = this.store.list().find((s) => s.id === r.sessionId);
      const result = row ? await this.store.settled(this.store.harness(row), r.submissionId) : undefined;
      if (result && result.status !== "done" && result.status !== "unanswered") continue;
      await this.finish(r, result);
    }

    const idle = db
      .prepare("SELECT * FROM remote_threads WHERE owned=1 AND archived=0 AND lastAt<?")
      .all(Date.now() - 7 * 86_400_000) as Thread[];
    for (const t of idle) {
      const row = this.store.list().find((s) => s.id === t.sessionId);
      const c = row && (await this.store.harness(row).conversation(t.conversationId as ConversationId, ctx));
      if (row && c) await this.store.archiveAgent(row, c).catch(() => {});
      db.prepare("UPDATE remote_threads SET archived=1 WHERE threadTs=?").run(t.threadTs);
    }
  }

  /** Keep only the 20 most recently active Slack message agents visible per session. Archived threads return on a new message. */
  private async pruneThreads() {
    for (const meta of ["slack_session", "oncall_session"]) {
      const sessionId = this.meta(meta);
      const row = sessionId && this.store.list().find((r) => r.id === sessionId);
      if (!row) continue;
      const old = this.store.catalog
        .prepare(`SELECT t.conversationId FROM slack_threads t
          LEFT JOIN conversation_archived a ON a.sessionId=t.sessionId AND a.conversationId=t.conversationId
          WHERE t.sessionId=? AND a.conversationId IS NULL
          ORDER BY t.lastAt DESC,t.conversationId DESC LIMIT -1 OFFSET 20`)
        .all(row.id) as { conversationId: number }[];
      const h = this.store.harness(row);
      for (const { conversationId } of old) {
        const c = await h.conversation(conversationId as ConversationId, ctx);
        if (c) await this.store.archiveAgent(row, c);
      }
    }
  }

  private async once(m: SlackMessage, kind: Kind) {
    const key = `${m.channel}:${m.ts}`;
    if (this.store.catalog.prepare("SELECT 1 FROM slack_seen WHERE key=?").get(key)) return;
    await this.deliver(m, kind);
    this.store.catalog.prepare("INSERT OR IGNORE INTO slack_seen VALUES(?,?)").run(key, Date.now());
  }

  /** While PagerDuty shows you on call: new human messages and high-urgency alerts in the on-call channel. */
  private async pollOnCall() {
    const oncall = this.options.oncall;
    if (!oncall) return;
    if (Date.now() - this.onCall.checkedAt > 10 * 60_000) {
      try {
        const active = await oncall.active();
        if (active !== this.onCall.active) console.log(`[slack] on call: ${active ? "yes" : "no"}`);
        this.onCall = { active, checkedAt: Date.now() };
      } catch (e) {
        // A PagerDuty outage keeps the last answer and asks again next poll.
        console.error("[slack] on-call check:", e instanceof Error ? e.message : e);
      }
    }
    // Each shift starts fresh: messages from before it began are history, not work.
    if (!this.onCall.active) return void this.store.catalog.prepare("DELETE FROM meta WHERE key='slack_oncall_since'").run();
    let since = Number(this.meta("slack_oncall_since"));
    if (!since) this.setMeta("slack_oncall_since", String((since = Date.now() / 1000)));
    const messages = parseChannel(
      await this.slack.call("slack_read_channel", { channel_id: oncall.channel, limit: 20 }),
      oncall.channel,
    );
    for (const m of messages.sort((a, b) => Number(a.ts) - Number(b.ts))) {
      if (Number(m.ts) <= since || m.user === this.me.id || this.options.ignore.has(m.user)) continue;
      const alert = isHighUrgencyAlert(m);
      if (m.bot && !alert) continue;
      await this.once(m, alert ? "alert" : "oncall");
    }
  }

  private async createReviewAgent(
    row: SessionRow,
    pr: ReviewRequest["pr"],
    thread: ReviewRequest["thread"],
    name: string,
    previous?: { review: object; thread: object },
  ) {
    const review = this.options.review!;
    const h = this.store.harness(row);
    const pi = this.piOf(row);
    const policy = this.store.opened.get(row.id)?.policy;
    const c = await h.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: row.provider, modelId: row.model },
          cwd: row.cwd,
          thinkingLevel: "medium",
          extensions: [review.extension, ...(pi ? [pi] : []), ...(policy ? [policy] : [])],
        },
        init: async (tx, id) => {
          Object.assign(await tx.doc(PrReview, id), previous?.review ?? { url: pr.url });
          Object.assign(await tx.doc(SlackThread, id), previous?.thread ?? thread);
        },
      },
      ctx,
    );
    this.store.catalog
      .prepare("INSERT OR REPLACE INTO pr_reviews(sessionId,key,conversationId) VALUES(?,?,?)")
      .run(row.id, pr.key, c.id as number);
    this.store.setAgentName(row, c.id as number, name);
    this.store.touchAgent(row, c.id as number);
    return c;
  }

  /** Retire reviews that predate PR-bot cleanup; only new requests remain active. */
  private async migrateReviews() {
    if (this.reviewsMigrated || !this.options.review) return;
    if (this.meta("pr_reviews_fresh_v1")) return void (this.reviewsMigrated = true);
    const old = this.store.catalog
      .prepare("SELECT sessionId,key,conversationId FROM pr_reviews")
      .all() as { sessionId: string; key: string; conversationId: number }[];
    for (const item of old) {
      const source = this.store.list().find((row) => row.id === item.sessionId);
      const c = source && (await this.store.harness(source).conversation(item.conversationId as ConversationId, ctx));
      if (source && c) {
        const status = await this.store.agentSummary(source, c);
        if (!status.busy && !status.background) await this.store.archiveAgent(source, c);
      }
      this.store.catalog
        .prepare("DELETE FROM pr_reviews WHERE sessionId=? AND key=?")
        .run(item.sessionId, item.key);
    }
    this.setMeta("pr_reviews_fresh_v1", String(Date.now()));
    this.reviewsMigrated = true;
  }

  /** One review agent per pull request. Follow-ups reuse it and move it to end of PR-bot. */
  async startReview(r: ReviewRequest) {
    const review = this.options.review;
    if (!review || !this.botEnabled("pr")) throw Error("PR reviews are off");
    await this.migrateReviews();
    const row = await this.reviewSession();
    const h = this.store.harness(row);
    const known = this.store.catalog
      .prepare("SELECT conversationId FROM pr_reviews WHERE sessionId=? AND key=?")
      .get(row.id, r.pr.key) as { conversationId: number } | undefined;
    let c = known ? await h.conversation(known.conversationId as ConversationId, ctx) : undefined;
    const name = `${await review.author(r.pr)}-${r.pr.repo}-${r.pr.number}`;
    if (c) {
      const id = c.id;
      await c.commit(async (tx) => void Object.assign(await tx.doc(SlackThread, id), r.thread), ctx);
      await this.ensureExtensions(c, [this.piOf(row)]);
    } else c = await this.createReviewAgent(row, r.pr, r.thread, name);
    await this.store.send(c, {
      content: `Review request for ${r.pr.url}, asked in ${r.thread.channelName} (${r.thread.channel}${r.thread.threadTs ? `, thread ${r.thread.threadTs}` : ""}).`,
      requestId: r.requestId,
    });
    this.store.unarchiveAgent(row, c.id as number);
    this.store.touchAgent(row, c.id as number);
    this.store.setAgentName(row, c.id as number, name);
    return `${known ? "Sent to the existing" : "Started the"} review agent "${name}" in PR-bot. It saves a pending GitHub review and drafts the Slack note in this thread.`;
  }

  /** The device's Pi skills and tools (absent when the provider is not pi), which every agent gets by default. */
  private piOf(row: SessionRow) {
    return this.store.opened.get(row.id)?.addons.all.pi;
  }

  /** Agents created before an extension existed get it on their next message. */
  private async ensureExtensions(c: Conversation, wanted: (Extension | undefined)[]) {
    const agent = await c.agent(ctx);
    const missing = wanted.filter((e): e is Extension => !!e && !agent.extensions.some((x) => x.name === e.name));
    if (missing.length) await c.configure({ extensions: [...agent.extensions, ...missing] }, ctx);
  }

  private async namedSession(meta: string, name: string): Promise<SessionRow> {
    const id = this.meta(meta);
    const row = id ? this.store.list().find((r) => r.id === id) : undefined;
    if (row) return row;
    const created = await this.store.create({
      name,
      cwd: this.store.startDirs[0],
      model: this.store.routedModel(),
    });
    this.setMeta(meta, created.id);
    return this.store.row(created.id);
  }

  private session() {
    return this.namedSession("slack_session", "DM-bot");
  }

  private oncallSession() {
    return this.namedSession("oncall_session", "Oncall-bot");
  }

  private reviewSession() {
    return this.namedSession("pr_session", "PR-bot");
  }

  private async deliver(m: SlackMessage, kind: Kind) {
    const row = kind === "direct" ? await this.session() : await this.oncallSession();
    const h = this.store.harness(row);
    // Channel mentions are answered in the mention's thread; a DM without a thread is one ongoing conversation.
    const threadTs = m.threadTs ?? (isDirect(m) ? undefined : m.ts);
    const key = threadTs ? `${m.channel}:${threadTs}` : m.channel;
    const known = this.store.catalog
      .prepare("SELECT conversationId FROM slack_threads WHERE sessionId=? AND key=?")
      .get(row.id, key) as { conversationId: number } | undefined;
    let c = known ? await h.conversation(known.conversationId as ConversationId, ctx) : undefined;
    const start = this.options.review?.start;
    const pi = this.piOf(row);
    if (c) await this.ensureExtensions(c, [start, pi]);
    if (!c) {
      const policy = this.store.opened.get(row.id)?.policy;
      c = await h.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model: { provider: row.provider, modelId: row.model },
            cwd: row.cwd,
            thinkingLevel: "low",
            extensions: [
              this.extension,
              ...(kind !== "direct" && this.options.oncall ? [this.options.oncall.extension] : []),
              ...(start ? [start] : []),
              ...(pi ? [pi] : []),
              ...(policy ? [policy] : []),
            ],
          },
          init: async (tx, id) => {
            Object.assign(await tx.doc(SlackThread, id), {
              channel: m.channel,
              channelName: m.channelName,
              threadTs: threadTs ?? null,
            });
          },
        },
        ctx,
      );
      this.store.catalog
        .prepare("INSERT OR REPLACE INTO slack_threads(sessionId,key,conversationId,lastAt) VALUES(?,?,?,?)")
        .run(row.id, key, c.id as number, Number(m.ts) * 1000);
      const alertName = m.text.match(/Alert: ([^|>*]+)/)?.[1]?.trim() ?? m.text.match(/\|([^>]+)>/)?.[1] ?? "alert";
      this.store.setAgentName(
        row,
        c.id as number,
        kind === "alert" ? `Alert · ${alertName.slice(0, 60)}` : `${m.channelName} · ${m.userName}`,
      );
    }
    this.store.catalog
      .prepare("UPDATE slack_threads SET lastAt=? WHERE sessionId=? AND key=?")
      .run(Number(m.ts) * 1000, row.id, key);
    await this.store.send(c, { content: prompt(m, kind), requestId: `slack:${m.channel}:${m.ts}` });
    this.store.unarchiveAgent(row, c.id as number);
  }
}
