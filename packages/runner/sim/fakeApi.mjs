// A stand-in for the Anthropic API, so that the real Claude Code can work in the simulation
// without a token. It runs in the dev container (e2e.mjs copies it there):
//   node fakeApi.mjs <port>        and ANTHROPIC_BASE_URL=http://127.0.0.1:<port> for Claude
//
// What the "model" does is in the last prompt:
//   RUN <n> <command>    calls Bash with the command n times, one after the other, then says "finished"
//   COUNT                says how many tools were called in the conversation so far
//   ASK                  asks the user which colour, then says "finished"
//   CALLS <json>         calls the tools of [[name, input], ...] one after the other, then says "finished"
//   COORDINATE <json>    { start, updates, then }: calls the tools of start as CALLS does, and those of
//                        then once it has had that many updates of sessions it started
//   anything else        is answered with "ok"
import { createServer } from 'node:http';

const blocks = (message) => (typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content);

/** The answer's one content block. */
function answer({ messages, tools = [] }) {
  const all = messages.flatMap((message) => blocks(message).map((block) => ({ role: message.role, block })));
  const command = /(?:^|\n)(RUN (\d+) (.+)|COUNT|ASK|CALLS (.+)|COORDINATE (.+))\s*$/;
  const at = all.findLastIndex(({ role, block }) => role === 'user' && block.type === 'text' && command.test(block.text));
  if (at < 0 || !tools.some((tool) => tool.name === 'Bash')) return { type: 'text', text: 'ok' };
  const [, what, times, script, calls, coordinate] = command.exec(all[at].block.text);
  /** Makes these calls after `from`, one after the other. */
  const call = (list, from) => {
    const made = all.slice(from).filter(({ block }) => block.type === 'tool_use');
    const next = list[made.filter(({ block }) => block.name !== 'ToolSearch').length];
    if (!next) return { type: 'text', text: 'finished' };
    const [name, input] = next;
    const id = `toolu_${Date.now().toString(36)}${made.length}`;
    // The real model looks up a tool whose description is not in the request yet.
    const known = tools.some((tool) => tool.name === name && !tool.defer_loading) || all.some(({ block }) => block.name === 'ToolSearch' && block.input.query === `select:${name}`);
    return known ? { type: 'tool_use', id, name, input } : { type: 'tool_use', id, name: 'ToolSearch', input: { query: `select:${name}`, max_results: 1 } };
  };
  if (coordinate) {
    const updates = all.flatMap(({ role, block }, i) => (i > at && role === 'user' && block.type === 'text' && /^\[Child Session Update\]/m.test(block.text) ? [i] : []));
    const { start, updates: enough, then } = JSON.parse(coordinate);
    if (updates.length === 0) return call(start, at);
    return updates.length === enough ? call(then, updates.at(-1)) : { type: 'text', text: 'ok' };
  }
  // A later prompt that is no command, such as "Continue.", is answered with "ok".
  if (all.slice(at + 1).some(({ role, block }) => role === 'user' && block.type === 'text' && /^(Continue\.|\[Resuming|\[Child Session Update\])/m.test(block.text))) return { type: 'text', text: 'ok' };
  if (calls) return call(JSON.parse(calls), at);
  if (what === 'ASK') {
    if (all.slice(at).some(({ block }) => block.type === 'tool_result')) return { type: 'text', text: 'finished' };
    const options = ['Teal', 'Amber'].map((label) => ({ label, description: label }));
    return { type: 'tool_use', id: `toolu_${Date.now().toString(36)}`, name: 'AskUserQuestion', input: { questions: [{ question: 'Which colour?', header: 'Colour', multiSelect: false, options }] } };
  }
  if (!times) return { type: 'text', text: String(all.filter(({ block }) => block.type === 'tool_use').length) };
  const done = all.slice(at).filter(({ block }) => block.type === 'tool_result').length;
  if (done >= Number(times)) return { type: 'text', text: 'finished' };
  return { type: 'tool_use', id: `toolu_${Date.now().toString(36)}${done}`, name: 'Bash', input: { command: script, description: 'One step' } };
}

const usage = { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const json = (value, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const path = req.url.split('?')[0];
    if (path === '/v1/messages/count_tokens') return json({ input_tokens: 100 });
    if (path !== '/v1/messages') return json({ type: 'error', error: { type: 'not_found_error', message: 'not here' } }, 404);
    const request = JSON.parse(body);
    const block = answer(request);
    const stop_reason = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
    const message = { id: `msg_${Date.now().toString(36)}`, type: 'message', role: 'assistant', model: request.model, content: [], stop_reason: null, stop_sequence: null, usage };
    if (!request.stream) return json({ ...message, content: [block], stop_reason });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message });
    send('content_block_start', { index: 0, content_block: block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } });
    send('content_block_delta', { index: 0, delta: block.type === 'text' ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } });
    send('message_stop', {});
    res.end();
  });
}).listen(Number(process.argv[2]), '127.0.0.1');
