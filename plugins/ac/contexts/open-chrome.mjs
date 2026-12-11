#!/usr/bin/env node
// 이름으로 지목한 크롬 프로필을 찾아 띄우고, 그 크롬의 deviceId와 이 컴퓨터의 기본 크롬을 적어 둔다.
// 언제 무엇을 부르는지는 [크롬을 사용하기 전에](screen-operation.md#크롬을-사용하기-전에)가 정한다.
//
// 연결 목록 조회와 선택은 MCP 도구(list_connected_browsers·select_browser)라 여기서 못 한다.
//
// 적어 두는 파일은 레포 밖 ~/.claude/chrome-profiles.json이다. 기본 크롬도 deviceId도 컴퓨터마다 다르다.
//   { "default": "<이메일>", "deviceIds": { "<이메일>": "<deviceId>" }, "aliases": { "<별칭>": "<이메일>" } }
// 별칭은 사용자가 부르는 말이 이메일 앞부분과 다를 때 적는다. 앞부분이 비슷한 프로필이 여럿일 수 있어 짐작으로 잇지 않는다.
// 프로필 폴더는 적지 않는다. 크롬의 Local State에 폴더별 이메일이 있어 매번 찾을 수 있다.
// deviceId는 적어야 한다. 확장 저장소(LevelDB)는 압축돼 있어 대부분 못 읽고, 연결 목록의 표시 이름은
// 같은 크롬인데도 바뀐다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const EXTENSION_ID = 'fcoeoabgfenejglbffodgkkbkcdhcgfn';
const WAIT_MS = 10_000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const USAGE = `사용법: node <plugins/ac/contexts 폴더>/open-chrome.mjs [이름] [--launch | --wait] [--device <deviceId>] [--set-default] [--alias <별칭>]
  이름           크롬 프로필의 이메일, 그 @ 앞부분, 별칭 중 하나. 없으면 이 컴퓨터의 기본 크롬
  --launch       그 프로필로 빈 창을 띄우고, 연결될 시간을 10초 기다린 뒤 끝난다
  --wait         띄우지 않고 10초 기다린 뒤 끝난다
  --device <id>  그 크롬의 deviceId를 적는다
  --set-default  그 크롬을 이 컴퓨터의 기본 크롬으로 적는다
  --alias <별칭> 그 크롬을 앞으로 이 말로도 부르게 적는다`;

const configPath = path.join(os.homedir(), '.claude', 'chrome-profiles.json');

await main();

async function main() {
  const { name: givenName, launch, wait, device, setDefault, alias } = readArgs();
  if (process.platform !== 'win32') fail('Windows에서만 크롬을 띄울 수 있다. 사용자에게 크롬을 켜 달라고 한다.');

  const userData = path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'User Data');
  const profiles = readProfiles(userData);
  const config = readConfig();

  if ((device || setDefault || alias) && !givenName) fail(`--device·--set-default·--alias에는 이름이 필요하다.\n${listEmails(profiles)}`);
  const name = givenName ? (config.aliases[givenName] ?? givenName) : config.default;
  if (!name) fail(`이 컴퓨터의 기본 크롬이 정해지지 않았다. 어느 것으로 할지 사용자에게 묻고 "<이메일> --set-default"로 적는다.\n${listEmails(profiles)}`);

  const matched = profiles.filter(({ email }) => email === name || email.split('@')[0] === name);
  if (matched.length === 0) fail(`"${name}" 크롬을 못 찾았다. 아래 중 하나를 가리키는 말이면 어느 것인지 사용자에게 묻고 "<이메일> --alias ${name}"로 적는다.\n${listEmails(profiles)}`);
  if (matched.length > 1) fail(`"${name}" 크롬이 여럿이다. 어느 것인지 사용자에게 묻고 이메일 전체로 다시 부른다: ${matched.map((profile) => profile.email).join(', ')}`);
  const [{ dir, email }] = matched;

  if (device) {
    const owner = Object.keys(config.deviceIds).find((other) => other !== email && config.deviceIds[other] === device);
    if (owner) fail(`그 deviceId는 "${owner}" 크롬의 것으로 이미 적혀 있다.`);
    config.deviceIds[email] = device;
  }
  if (setDefault) config.default = email;
  if (alias) {
    if (profiles.some((profile) => profile !== matched[0] && [profile.email, profile.email.split('@')[0]].includes(alias))) {
      fail(`"${alias}"는 다른 크롬의 이름이라 별칭으로 못 적는다.`);
    }
    config.aliases[alias] = email;
  }
  if (device || setDefault || alias) writeConfig(config);

  console.log(`크롬: ${email}${config.default === email ? ' (기본 크롬)' : ''}`);
  console.log(`deviceId: ${config.deviceIds[email] ?? '아직 모름'}`);
  if (!config.deviceIds[email]) {
    for (const [other, id] of Object.entries(config.deviceIds)) console.log(`  ${id}는 ${other} 크롬이다`);
  }
  if (launch) {
    launchProfile(dir);
    console.log('빈 창을 띄웠다');
  }
  if (launch || wait) await setTimeout(WAIT_MS);
}

function readArgs() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        launch: { type: 'boolean', default: false },
        wait: { type: 'boolean', default: false },
        device: { type: 'string' },
        'set-default': { type: 'boolean', default: false },
        alias: { type: 'string' },
      },
    });
  } catch (error) {
    fail(`${error.message}\n${USAGE}`);
  }
  const { values, positionals } = parsed;
  if (positionals.length > 1) fail(`이름은 하나만 준다.\n${USAGE}`);
  if (values.device !== undefined && !UUID.test(values.device)) fail(`deviceId 꼴이 아니다: ${values.device}\n${USAGE}`);
  if (values.launch && values.wait) fail(`--launch와 --wait는 함께 주지 않는다.\n${USAGE}`);
  return {
    name: positionals[0]?.toLowerCase(),
    launch: values.launch,
    wait: values.wait,
    device: values.device?.toLowerCase(),
    setDefault: values['set-default'],
    alias: values.alias?.toLowerCase(),
  };
}

// 확장이 설치된 프로필만 대상이다. 없는 프로필은 띄워도 연결되지 않는다.
function readProfiles(userData) {
  let infoCache;
  try {
    infoCache = JSON.parse(fs.readFileSync(path.join(userData, 'Local State'), 'utf8')).profile.info_cache;
  } catch (error) {
    fail(`크롬 프로필 목록을 못 읽었다: ${error.message}`);
  }
  return Object.entries(infoCache)
    .filter(([dir, info]) => info.user_name && fs.existsSync(path.join(userData, dir, 'Extensions', EXTENSION_ID)))
    .map(([dir, info]) => ({ dir, email: info.user_name.toLowerCase() }));
}

function listEmails(profiles) {
  return `Claude 확장이 설치된 크롬: ${profiles.map((profile) => profile.email).join(', ') || '없음'}`;
}

function readConfig() {
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    return { deviceIds: {}, aliases: {} };
  }
  try {
    const config = JSON.parse(text);
    return { ...config, deviceIds: config.deviceIds ?? {}, aliases: config.aliases ?? {} };
  } catch (error) {
    // 빈 값으로 넘기면 다음 쓰기가 적혀 있던 것을 지운다.
    fail(`${configPath}를 못 읽었다: ${error.message}`);
  }
}

function writeConfig(config) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

function launchProfile(dir) {
  const chrome = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
    .filter(Boolean)
    .map((base) => path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    .find((file) => fs.existsSync(file));
  if (!chrome) fail('chrome.exe를 찾지 못했다. 사용자에게 크롬을 켜 달라고 한다.');
  spawn(chrome, [`--profile-directory=${dir}`, '--new-window', 'about:blank'], { detached: true, stdio: 'ignore' }).unref();
}

function fail(reason) {
  console.error(reason);
  process.exit(1);
}
