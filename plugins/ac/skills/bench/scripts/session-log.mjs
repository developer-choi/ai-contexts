// session-usage.mjs·seat-usage.mjs가 함께 쓰는 Claude Code 세션 로그(jsonl) 읽기.
import fs from 'node:fs';

export const readEntries = (file) => fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => {
  try { return JSON.parse(line); } catch { return null; }
}).filter(Boolean);

export const textOf = (entry) => {
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  return (content || []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
};

// 사람이 입력한 줄만 구간 경계로 사용한다. 도구 결과·시스템이 넣은 줄(<태그>로 시작)·다른 세션 메시지·작업 알림·중단 표시는 뺀다.
export function isUserTurn(entry) {
  if (entry.type !== 'user' || entry.isMeta || entry.isSidechain) return false;
  const content = entry.message?.content;
  if (Array.isArray(content) && content.some((block) => block.type === 'tool_result')) return false;
  const text = textOf(entry).trim();
  if (!text || text.startsWith('[Request interrupted')) return false;
  return text.includes('<command-name>') || !text.startsWith('<');
}
