// Opt-in test peer. Only the approved synthetic turn reaches the provider.
// Validate decisions after generation. Never supply an answer or repair a tool.
import { randomBytes } from "node:crypto";
import { modelGate } from "./model-gate.mjs";
import { mmspFetch } from "./model-mmsp.mjs";
import { share, report } from "./delegated-model.mjs";

export const sample = "测试报告\n联调样本 Q13";
const echoes = ["A01", "B01", "D01", "A02", "B02", "A03", "B03"];
const corpus = [...echoes.map((s) => "只回复 " + s), share, report];
const tools = ["list_bindings", "propose_bindings", "create_report", "send_artifact"];
const prefix = "mcp__world__";
function check(value) {
  if (!value) throw Error("field_model_refused");
}

// This peer consumes the single fully validated SSE packet returned by mmspFetch.
export function fieldExchange(infer, progress = () => {}) {
  const aliases = new Map(),
    used = new Set();
  return async (url, options) => {
    const request = JSON.parse(options.body);
    const [system, msg, ...history] = request.messages;
    const user = JSON.parse(msg.content);
    const { eventId, scope } = user.origin;
    const index = corpus.indexOf(user.text);
    const turn = history.length / 2;
    check(index >= 0 && Number.isInteger(turn) && turn <= 2 && /^[0-9a-f]{64}$/.test(eventId));
    const echo = echoes[index],
      privateCall = user.text === share;
    const room = echo ? (echo[0] === "D" ? "dm" : echo[0].toLowerCase()) : privateCall ? "dm" : "b";
    check(scope === "qq1/" + room && (!echo || turn === 0));
    const marker = index + "/" + turn;
    check(!used.has(marker));
    if (turn === 0) {
      check(!aliases.has(eventId));
      aliases.set(eventId, { index, id: randomBytes(32).toString("hex") });
    }
    const alias = aliases.get(eventId);
    check(alias?.index === index && (!turn || used.has(index + "/" + (turn - 1))));
    used.add(marker);
    user.origin.eventId = alias.id;
    msg.content = JSON.stringify(user);
    const expected = privateCall ? tools.slice(0, 2) : tools.slice(2);
    for (let n = 0; n < turn; n++) {
      const fn = history[2 * n].tool_calls[0].function;
      check(fn.name === prefix + expected[n]);
      fn.arguments = JSON.stringify({ event: alias.id });
    }
    system.content += " 严格遵守用户的短答格式，不加引号、标点或解释。";
    if (user.text === report)
      system.content +=
        " 本次测试报告只能使用以下两行合成样本，换行保留，不添加任何其他内容：\n" + sample;
    const reply = await infer(url, { ...options, body: JSON.stringify(request) });
    const raw = await reply.text();
    check(reply.status === 200 && raw.startsWith("data: ") && raw.endsWith("\n\ndata: [DONE]\n\n"));
    const packet = JSON.parse(raw.slice(6, raw.indexOf("\n")));
    const { delta, finish_reason: finish } = packet.choices[0];
    const action = echo ? undefined : expected[turn];
    if (action) {
      check(finish === "tool_calls" && delta.tool_calls?.length === 1);
      const fn = delta.tool_calls[0].function;
      check(fn.name === prefix + action);
      const args = JSON.parse(fn.arguments);
      check(args?.event === alias.id);
      if (action === "create_report") check(args.text === sample);
      if (action === "send_artifact")
        check(args.artifactId === JSON.parse(history[1].content).artifactId);
      if (action === "propose_bindings") {
        const names = JSON.parse(history[1].content).bindings.map((x) => x.name);
        check(
          args.mode === "share" &&
            names.length === 2 &&
            Array.isArray(args.names) &&
            args.names.length === 2 &&
            names.every((name) => args.names.includes(name)),
        );
      }
      // Restore only the opaque event reference. Other arguments remain model-generated.
      fn.arguments = JSON.stringify({ ...args, event: eventId });
    } else {
      check(
        finish === "stop" &&
          !delta.tool_calls &&
          typeof delta.content === "string" &&
          delta.content.trim(),
      );
      if (echo) check(delta.content === echo);
    }
    progress({
      step: echo ?? (privateCall ? "share" : "report"),
      state: "inferred",
      decision: action ?? "text",
    });
    return new Response("data: " + JSON.stringify(packet) + "\n\ndata: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  };
}

export async function fieldModel(
  { stream, model, key, fetchImpl, interactive, progress, signal },
  run,
) {
  const infer = fieldExchange(mmspFetch(stream, fetchImpl), progress);
  let job,
    failed = false;
  try {
    const usage = await modelGate(
      {
        endpoint: stream.replace(/stream$/, "chat/completions"),
        model,
        key,
        corpus,
        interactive,
        limits: { tasks: 9, requests: 13 },
        async fetchImpl(url, opts) {
          check(!failed && !signal?.aborted);
          try {
            return await infer(url, {
              ...opts,
              signal: signal ? AbortSignal.any([opts.signal, signal]) : opts.signal,
            });
          } catch {
            failed = true;
            throw Error("field_provider_failure");
          }
        },
      },
      (gate) => {
        const checkModel = () =>
          check(!gate.signal.aborted && !failed && !gate.stats().refused && !signal?.aborted);
        job = run(
          { offline: true, offlinePort: gate.offlinePort, offlineToken: gate.token },
          checkModel,
        );
        return job;
      },
    );
    check(
      !failed &&
        usage.tasks === 9 &&
        usage.requests === 13 &&
        usage.metered === 13 &&
        !usage.refused,
    );
    return usage;
  } catch {
    // Gate expiry aborts the wait loop. Let the harness close the gateway and child process.
    if (job) await job.catch(() => {});
    throw Error(failed ? "field_provider_failure" : "field_run_incomplete");
  }
}
