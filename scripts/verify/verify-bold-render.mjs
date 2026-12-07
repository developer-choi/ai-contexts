#!/usr/bin/env node
// check-bold-render.mjs의 판정을 고정한다. BROKEN·FINE은 2026-12-07 GitHub에 푸시해 렌더 결과를 본 것이고,
// INTENDED는 GitHub에서 `**`가 글자로 남지만 굵게 하려던 것이 아니라 통과시키는 꼴이다.
// exit 0: 모두 일치, exit 1: 어긋남.
import { detectBrokenBold } from "../hooks/check-bold-render.mjs";

const T = "`";
const code = (s) => s.replaceAll("@", T); // 사례 안의 @는 백틱이다

const BROKEN = [
  "앞 **@코드@**를 다", "앞 **@코드@**is", "앞 **@코드@**→다", "앞 **가.**를 다", "앞 **가(나)**를 다", "앞 **[가]**를 다", '앞 **"가"**를 다',
  "앞 **가:**를 다", "앞 **가?**를 다", "앞 **「가」**를 다", "앞 **가 $**를 다", "앞 **가%**를 다", "앞 **가…**를 다", "앞 **가 [링크](https://example.com)**를 다",
  "앞**@코드@** 끝", '앞**"가" 나** 끝', "앞**(가) 나** 끝", "- ** 가나 ** 다", "**가나 ** 다", "앞 ** 가나** 다", "앞 **가나 다", "앞 가나** 다",
  "앞 ***@가@***를 다", "앞 **@가@**를 나 **다** 라", "앞 ~~**@가@**~~를 다", "앞 **가\\***를 다", "앞 **가&quot;**를 다", "앞 **@가@**~다",
  "가 **나\n\n다** 라", "| **@가@**를 | 나 |", "# **@가@**를", "> **@가@**를", "- 가\n    - **@가@**를", "<div>\n**가** 나\n</div>", "<details>\n<summary>**가** 나</summary>\n\n나\n</details>",
];
const FINE = [
  "앞 **가나**를 다", "앞 **@코드@** 다", "앞 **@코드@**: 다", "앞 **@코드@**(다)", "앞 **가★**를 다", "앞 **가✅**를 다", "앞**가나** 끝", "(**@코드@** 끝",
  "앞 **@코드@를** 다", "앞 **가격**(원)은 다", "앞 @코드@를 다", "앞 @**가@ 다", "앞 **가 *나*** 라", "앞 **가~**를 다", "앞 **가\n나** 다", "앞 <b>@가@</b>를 다",
  "@@@md\n**@가@**를\n@@@", "- 가\n\n  @@@md\n  **@가@**를\n  @@@", "- 가\n\n      **@가@**를", "가\n\n    **@가@**를", "<!--\n**@가@**를\n\n**@가@**를\n-->", "* **가** 나", "***",
];
const INTENDED = ["앞 \\*\\*가\\*\\* 다", "앞 2 ** 3 다", "앞 src/**/*.ts 다", "앞 <https://example.com/**/x> 다"];

let failed = 0;
for (const [cases, broken] of [[BROKEN, true], [FINE, false], [INTENDED, false]]) {
  for (const c of cases) {
    if ((detectBrokenBold(code(c)).length > 0) === broken) continue;
    failed += 1;
    console.error("FAIL " + (broken ? "놓침" : "오탐") + ": " + JSON.stringify(code(c)));
  }
}
const total = BROKEN.length + FINE.length + INTENDED.length;
console.log(failed ? total + "건 중 " + failed + "건 어긋남" : total + "건 모두 일치");
process.exit(failed ? 1 : 0);
