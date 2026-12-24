// A Chat `tool` message is text-only, so tool-result images follow it in a `user` message.
import { anthropicAdapter } from './anthropic';
import { openaiAdapter } from './openai';
import { responsesRequestIn } from './responses-client';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const URL_ = 'https://example.test/b.png';
const messagesOf = (ir: Parameters<typeof openaiAdapter.requestOut>[0]): unknown[] =>
  (openaiAdapter.requestOut(ir) as { messages: unknown[] }).messages;

describe('tool-result images to an OpenAI-compatible upstream', () => {
  it('sends a Responses function_call_output image after all the tool messages', () => {
    const ir = responsesRequestIn({
      model: 'm',
      input: [
        { type: 'function_call', call_id: 'a', name: 'shot', arguments: '{}' },
        { type: 'function_call', call_id: 'b', name: 'shot', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'a',
          output: [
            { type: 'input_text', text: 'done' },
            { type: 'input_image', image_url: PNG },
          ],
        },
        {
          type: 'function_call_output',
          call_id: 'b',
          output: [{ type: 'input_image', image_url: URL_, detail: 'low' }],
        },
      ],
    });
    expect(messagesOf(ir).slice(1)).toEqual([
      { role: 'tool', tool_call_id: 'a', content: 'done' },
      { role: 'tool', tool_call_id: 'b', content: '' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Image output of tool call a:' },
          { type: 'image_url', image_url: { url: PNG } },
          { type: 'text', text: 'Image output of tool call b:' },
          { type: 'image_url', image_url: { url: URL_, detail: 'low' } },
        ],
      },
    ]);
  });

  it('sends a /v1/messages tool_result image too', () => {
    const ir = anthropicAdapter.requestIn({
      model: 'm',
      max_tokens: 10,
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'shot', input: {} }] },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't',
              content: [{ type: 'image', source: { type: 'url', url: URL_ } }],
            },
          ],
        },
      ],
    });
    expect(messagesOf(ir).slice(1)).toEqual([
      { role: 'tool', tool_call_id: 't', content: '' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Image output of tool call t:' },
          { type: 'image_url', image_url: { url: URL_ } },
        ],
      },
    ]);
  });

  it('adds no message for a tool result without an image', () => {
    const ir = anthropicAdapter.requestIn({
      model: 'm',
      max_tokens: 10,
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'ls', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'a.ts' }] },
      ],
    });
    expect(messagesOf(ir).slice(1)).toEqual([{ role: 'tool', tool_call_id: 't', content: 'a.ts' }]);
  });
});
