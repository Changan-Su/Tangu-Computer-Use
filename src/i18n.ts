// Spoken fallbacks follow the caller's language.
const en = {
  done: 'Done.',
  unclear: 'What should I do next?',
  send: 'Should I send this message to {target}?',
  blind: 'I could not read who this goes to. Should I send it anyway?',
  remove: 'Should I delete “{target}”?',
  pay: 'Should I confirm this payment for “{target}”?',
  secret: 'Should I enter private information in “{target}”?',
  missing: 'Live session needs {missing}. Nothing was sent.',
  disabled: 'Live control is off or unavailable.',
  invalid: 'Provide first as a spoken request and app as an optional app name.',
  idle: 'Live session ended after ten minutes of silence.',
  ended: 'Live session ended at the caller’s request.',
  input: 'Live input failed. Do not repeat any previous input.',
  picture: 'I could not verify the current window. No further input was sent.',
  blocked: 'Live control stopped. Check the current window before continuing. Never repeat previous inputs.',
  uncertain: 'The last action may have been sent. Do not repeat it.',
  touched: 'You used this window, so I stopped. Tell me when to continue.',
  allowance: 'Live session reached the request limit. Start a new live session for the next request. Do not repeat previous inputs.',
  busy: 'The model is busy. I’ll wait. It may take a minute, and I’m still listening.',
  stuck: 'I got stuck on this step and stopped. Tell me how to go on.',
  handoff: 'Handoff: {reason}',
};

const zh: typeof en = {
  done: '好了。',
  unclear: '接下来要我做什么？',
  send: '要把这条消息发给{target}吗？',
  blind: '我没看清这条消息会发给谁，还要发送吗？',
  remove: '要删除“{target}”吗？',
  pay: '要确认这笔付款“{target}”吗？',
  secret: '要在“{target}”里输入私密信息吗？',
  missing: '实时语音操控需要 {missing}，未执行任何操作。',
  disabled: '实时操控未开启或不可用。',
  invalid: '请在 first 中填写语音请求，app 可填写应用名称。',
  idle: '十分钟内没有收到语音，实时操控已结束。',
  ended: '已按你的要求结束实时语音操控。',
  input: '语音输入读取失败，请勿重复之前的操作。',
  picture: '无法核对当前窗口，已停止后续操作。',
  blocked: '实时操控已停止。请先核对当前窗口，不要重复之前的操作。',
  uncertain: '最后一步可能已经执行，请勿重复操作。',
  touched: '你操作了这个窗口，我先停下了。要继续时请告诉我。',
  allowance: '本次实时操控的请求次数已用完。下次请求请启动新的实时操控会话，不要重复之前的操作。',
  busy: '模型有点忙，可能要等一分钟。你可以继续说，我在听。',
  stuck: '这一步我没做成，先停下了。你说怎么继续。',
  handoff: '交给主模型处理：{reason}',
};

export function sessionText(words: string) {
  return /\p{Script=Han}/u.test(words) ? zh : en;
}
