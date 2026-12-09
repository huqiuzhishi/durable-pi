<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { ArrowUp, ChevronDown, Clock3, Octagon, Upload, X } from "lucide-vue-next";
import { MAX_UPLOAD_BYTES, type WhenBusy } from "@sdk/api";
import { newId } from "../client/ids";
import { commands, parseCommand, type SlashCommand } from "../client/commands";
import { message } from "../client/hub";
import {
  agentHandle,
  agentState,
  attempt,
  busy,
  client,
  device,
  interrupt,
  interrupting,
  online,
  selected,
  ui,
} from "../client/store";

const mode = ref<WhenBusy>("followUp");
const pending = ref(false);
const textarea = ref<HTMLTextAreaElement>();
const dragging = ref(false);
const uploading = ref(false);
const dropError = ref("");
let dragDepth = 0;

const hasDroppedFiles = (transfer: DataTransfer | null) =>
  Boolean(transfer && transfer.types.includes("Files"));

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (typeof reader.result !== "string") return reject(new Error(`Could not read ${file.name}`));
      const comma = reader.result.indexOf(",");
      resolve(comma === -1 ? "" : reader.result.slice(comma + 1));
    });
    reader.addEventListener("error", () => reject(new Error(`Could not read ${file.name}`)));
    reader.readAsDataURL(file);
  });
}

function insertAtCursor(snippet: string) {
  const el = textarea.value;
  const current = ui.composer;
  const start = el ? el.selectionStart : current.length;
  const end = el ? el.selectionEnd : current.length;
  const before = current.slice(0, start);
  const after = current.slice(end);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = !after || !/^\s/.test(after) ? " " : "";
  ui.composer = `${before}${lead}${snippet}${trail}${after}`;
  const pos = before.length + lead.length + snippet.length + trail.length;
  void nextTick(() => {
    el?.focus();
    el?.setSelectionRange(pos, pos);
  });
}

function onDragEnter(e: DragEvent) {
  if (!hasDroppedFiles(e.dataTransfer) || !online.value || !client.value) return;
  e.preventDefault();
  dragDepth++;
  dragging.value = true;
}

function onDragOver(e: DragEvent) {
  if (!hasDroppedFiles(e.dataTransfer) || !online.value || !client.value) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
}

function onDragLeave(e: DragEvent) {
  if (!hasDroppedFiles(e.dataTransfer)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dragging.value = false;
}

async function onDrop(e: DragEvent) {
  dragDepth = 0;
  dragging.value = false;
  if (!hasDroppedFiles(e.dataTransfer) || !online.value || !client.value) return;
  e.preventDefault();
  e.stopPropagation();
  dropError.value = "";

  const items = Array.from(e.dataTransfer?.items ?? []);
  let skippedDirs = 0;
  const dropped: File[] = [];
  if (items.length > 0) {
    for (const item of items) {
      if (item.kind !== "file") continue;
      if (item.webkitGetAsEntry?.()?.isDirectory) {
        skippedDirs++;
        continue;
      }
      const file = item.getAsFile();
      if (file) dropped.push(file);
    }
  } else {
    dropped.push(...Array.from(e.dataTransfer?.files ?? []));
  }
  if (!dropped.length) {
    if (skippedDirs > 0) dropError.value = "Folders cannot be dropped; drop files instead.";
    return;
  }

  uploading.value = true;
  const uploaded: string[] = [];
  const errors: string[] = [];
  if (skippedDirs > 0) errors.push("Folders were skipped");
  try {
    for (const file of dropped) {
      if (file.size > MAX_UPLOAD_BYTES) {
        errors.push(`${file.name} exceeds ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MiB limit`);
        continue;
      }
      try {
        const data = await readFileAsBase64(file);
        const { path } = await client.value.uploadFile(file.name, data);
        uploaded.push(path);
      } catch (err) {
        errors.push(`${file.name}: ${message(err)}`);
      }
    }
    if (uploaded.length) insertAtCursor(uploaded.join(" "));
    if (errors.length) dropError.value = errors.join(" · ");
  } finally {
    uploading.value = false;
  }
}
const historyIndex = ref(-1);
let historyDraft = "";
const promptHistory = computed(() =>
  agentState.value.items.flatMap((item) => (item.kind === "user" && item.text.trim() ? [item.text] : [])),
);

// Typing "/" lists the slash commands, then the device's Pi skills; arrows pick, Tab or Enter completes.
// `/skill:<name> [request]` is sent as text and the device inlines the skill.
type MenuItem = Pick<SlashCommand, "name" | "args" | "description">;
const menuIndex = ref(0);
const menuClosed = ref(false);
const skills = computed<MenuItem[]>(() =>
  (device.value?.info?.skills ?? []).map((s) => ({
    name: `skill:${s.name}`,
    args: "[request]",
    description: s.description.length > 90 ? `${s.description.slice(0, 89)}…` : s.description,
  })),
);
const matches = computed<MenuItem[]>(() => {
  const m = ui.composer.match(/^\/(\S*)$/);
  if (!m || menuClosed.value) return [];
  const q = m[1].toLowerCase();
  return [
    ...commands.filter((c) => c.name.startsWith(q)),
    ...skills.value.filter((s) => s.name.startsWith(q) || s.name.startsWith(`skill:${q}`)),
  ];
});
watch(
  () => ui.composer,
  () => {
    menuIndex.value = 0;
    if (!ui.composer.startsWith("/")) menuClosed.value = false;
  },
);
// Enter on a fully typed name runs it unless it needs an argument; otherwise the name completes.
async function pick(command: MenuItem, enter = false) {
  const runNow =
    !command.args || (enter && command.args.startsWith("[") && ui.composer === `/${command.name}`);
  if (!runNow) ui.composer = `/${command.name} `;
  else {
    ui.composer = `/${command.name}`;
    await send();
  }
}
function browseHistory(e: KeyboardEvent) {
  if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || !promptHistory.value.length) return false;
  const textarea = e.currentTarget as HTMLTextAreaElement;
  const before = textarea.value.slice(0, textarea.selectionStart);
  if (e.key === "ArrowUp" && !before.includes("\n")) {
    if (historyIndex.value < 0) historyDraft = ui.composer;
    historyIndex.value = Math.min(historyIndex.value + 1, promptHistory.value.length - 1);
  } else if (e.key === "ArrowDown" && historyIndex.value >= 0) {
    historyIndex.value--;
  } else return false;
  ui.composer = historyIndex.value < 0 ? historyDraft : promptHistory.value.at(-1 - historyIndex.value)!;
  void nextTick(() => textarea.setSelectionRange(ui.composer.length, ui.composer.length));
  e.preventDefault();
  return true;
}

function keydown(e: KeyboardEvent) {
  if (historyIndex.value >= 0 && browseHistory(e)) return;
  if (!matches.value.length) {
    if (browseHistory(e)) return;
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void send();
    }
    return;
  }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const n = matches.value.length;
    menuIndex.value = (menuIndex.value + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
  } else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey))
    void pick(matches.value[menuIndex.value], e.key === "Enter");
  else if (e.key === "Escape") menuClosed.value = true;
  else return;
  e.preventDefault();
  e.stopPropagation();
}

async function runCommand(text: string) {
  const parsed = parseCommand(text);
  if (!parsed) return false;
  pending.value = true;
  await attempt(async () => {
    await parsed.command.run(parsed.arg);
    ui.composer = "";
  });
  pending.value = false;
  return true;
}

// A retried send (same agent, text and mode) reuses its requestId, so the device admits it once.
async function send() {
  const content = ui.composer.trim();
  const handle = agentHandle.value;
  if (!content || pending.value || !handle) return;
  if (content.startsWith("/") && (await runCommand(content))) return;
  pending.value = true;
  const t = selected.value!;
  const key = `${t.deviceId}/${t.sessionId}/${t.agentId}`;
  let saved: { key: string; content: string; mode: string; requestId: string } | undefined;
  try {
    saved = JSON.parse(sessionStorage.getItem("dpi.pending-send") ?? "null");
  } catch {}
  const requestId =
    saved?.key === key && saved.content === content && saved.mode === mode.value
      ? saved.requestId
      : newId();
  sessionStorage.setItem(
    "dpi.pending-send",
    JSON.stringify({ key, content, mode: mode.value, requestId }),
  );
  await attempt(async () => {
    await handle.send(content, mode.value, requestId);
    sessionStorage.removeItem("dpi.pending-send");
    ui.composer = "";
  });
  pending.value = false;
}

function withdraw(id: number) {
  void attempt(() => agentHandle.value!.withdraw(id));
}
</script>

<template>
  <div class="composer-region">
    <div v-if="agentState.inbox.length" class="queue">
      <div v-for="item in agentState.inbox" :key="item.id">
        <Clock3 :size="18" /><span
          >{{ item.mode === "steer" ? "Steer" : "Queued" }}:
          {{ item.content ?? "Context update" }}</span
        ><button
          class="icon-button"
          :aria-label="`Withdraw submission ${item.id}`"
          title="Withdraw queued input"
          @click="withdraw(item.id)"
        >
          <X :size="18" />
        </button>
      </div>
    </div>
    <div v-if="uploading || dropError" class="drop-status" :class="{ err: !!dropError }">
      <span>{{ uploading ? `Uploading to ${device?.id ?? "device"}…` : dropError }}</span>
      <button
        v-if="dropError && !uploading"
        class="icon-button"
        aria-label="Dismiss file drop error"
        @click="dropError = ''"
      >
        <X :size="14" />
      </button>
    </div>
    <div
      class="composer"
      :class="{ dragging }"
      @dragenter="onDragEnter"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
    >
      <div v-if="dragging" class="drop-overlay">
        <Upload :size="16" />Drop files to upload to {{ device?.id ?? "device" }}
      </div>
      <ul v-if="matches.length" class="slash-menu" role="listbox" aria-label="Slash commands">
        <li
          v-for="(c, i) in matches"
          :key="c.name"
          role="option"
          :aria-selected="i === menuIndex"
          :class="{ active: i === menuIndex }"
          @mousedown.prevent="pick(c)"
        >
          <code>/{{ c.name }}</code
          ><span v-if="c.args" class="slash-args">{{ c.args }}</span
          ><span class="slash-desc">{{ c.description }}</span>
        </li>
      </ul>
      <textarea
        ref="textarea"
        v-model="ui.composer"
        rows="2"
        placeholder="Give your agent something to do, drop files, or type / for commands…"
        aria-label="Message your agent"
        @input="(historyIndex = -1), (dropError = '')"
        @keydown="keydown"
      />
      <div class="composer-toolbar">
        <div class="composer-left">
          <div class="queue-mode">
            <select
              v-model="mode"
              aria-label="When busy"
              title="Follow-up waits for this run. Steer joins after a tool round."
            >
              <option value="followUp">Follow-up</option>
              <option value="steer">Steer</option>
              <option value="reject">Reject if busy</option></select
            ><ChevronDown :size="24" aria-hidden="true" />
          </div>
        </div>
        <div class="composer-right">
          <button
            class="interrupt"
            :disabled="!busy || interrupting"
            title="Stop foreground work and owned subagents (Escape). Background jobs continue."
            @click="interrupt"
          >
            <Octagon :size="24" class="stop-sign" fill="currentColor" />Interrupt</button
          ><button
            class="send"
            aria-label="Send message"
            :disabled="!ui.composer.trim() || pending || !agentState.ready || !online"
            @click="send"
          >
            <ArrowUp :size="20" />
          </button>
        </div>
      </div>
    </div>
    <div class="composer-footnote">
      <span><i class="live-dot" />Closing this window never interrupts your agent.</span>
    </div>
  </div>
</template>
