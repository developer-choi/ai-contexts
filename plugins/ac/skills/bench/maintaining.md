# bench를 고친 diff 점검

이 폴더를 고친 diff는 서브에이전트(`model: sonnet`)를 백그라운드로 띄워 점검한다.

- skill-creator 스킬을 직접 로드하게 하고 diff가 새로 넣은 줄만 넘겨, skill-creator에 이미 있는 절차를 옮겨 적은 자리를 그 줄과 skill-creator 원문 인용으로 돌려받는다
- bench의 스킬·규칙 벤치는 eval 틀을 skill-creator에 맡기고 그 위에 기준만 얹으므로, 옮겨 적힌 절차는 skill-creator가 바뀌어도 안 따라간다
- 이 지적은 걷을지 사용자에게 묻는다. bench 고유분(그 위에 얹는 기준, 이 환경에서 겪은 함정)까지 겹친다고 걷으면 측정 없는 삭제가 된다
