# 상세 페이지

## CSR→SSR 전환: 서버 컴포넌트 await + loading.tsx

`useState`+`useEffect`로 그리는 CSR 상세 화면은 "JS 다운로드 → React 실행 → 데이터 요청 → 응답"을 차례로 기다린 뒤에야 첫 화면이 뜬다.
서버 컴포넌트가 데이터를 `await`로 직접 받아 그리면 이 대기가 사라지고, 같은 폴더의 `loading.tsx`가 그 사이 로딩 화면을 즉시 내려보낸다.
SSR을 선택하는 통상 기준(SEO·정적 빌드 배포)이 웹뷰·개인별 데이터 앞에서 무의미해지면, 남는 기준은 초기 로딩 속도 하나이고 그 경우 SSR(+Streaming)이 낫다.
