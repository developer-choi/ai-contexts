# 리스트·무한스크롤 페이지

## 무한스크롤 감지: IntersectionObserver

scroll 이벤트는 스크롤 1회에 콜백이 수십 번(32회+) 호출되어 메인 스레드에 부하를 준다.
throttle을 걸면 "호출 간격 ↔ 감지 정확도"라는 구조적 트레이드오프가 생긴다.
바닥에 sentinel 요소를 두고 IntersectionObserver로 감지하면 뷰포트 진입 시 콜백이 1회만 돌아 이 트레이드오프 자체가 사라진다.
(재사용 hook으로 분리)

## 무한스크롤 구현방식: Scroll vs IntersectionObserver vs Virtual list 3자 비교

세 방식을 근본부터 비교해 택할 수 있다.

- **Scroll 미선택**: 스크롤이 움직일 때마다 콜백이 호출돼 throttle이 필요한데, throttle 대기 중에 리스트가 임계점을 지나가면 그 순간엔 콜백이 호출되지 않고 대기가 끝난 뒤에야 호출된다. 정작 다음 페이지를 로드해야 할 시점을 놓친다. throttle 시간을 줄이면 호출이 다시 늘어 건 의미가 없어지는 구조적 트레이드오프.
- **Virtual list 미선택**: 한 화면에 항목이 수천 개씩 쌓일 때 필요한데, 하루에 한 곳으로 예약이 수천 건씩 들어오지 않는 등 항목 수가 그 정도가 아니면 굳이 도입할 이유가 없다.
- **IntersectionObserver 선택**: 감시 요소가 뷰포트에 들어오는 순간에만 콜백이 한 번 불려 스크롤 이벤트처럼 반복 호출되지 않고 throttle도 필요 없다.

버그 사례: `getNextPageParam`이 항상 `undefined`를 반환하면 react-query가 다음 페이지가 없는 것처럼 동작해 무한스크롤이 첫 페이지에서 멈춘다.
`getNextPageParam: (lastPage) => lastPage.hasNext ? nextCursor : undefined` 형태로 서버의 `hasNext`를 커서 산출에 반영해야 한다.

## 무한스크롤 캐싱: staleTime: Infinity + gcTime

`useInfiniteQuery`는 staleTime이 만료되면 누적된 1~n 페이지의 queryFn을 **한꺼번에** 재호출한다.
스크롤을 많이 내려둔 상태에서 window focus·refetch 시 짧은 시간에 N건이 동시 요청돼 서버 부하. staleTime을 Infinity로 두고 gcTime만으로 캐싱하면, 머무는 동안엔 fresh하게 유지되고 오래 뒤 복귀 시엔 캐시가 폐기돼 1페이지부터 다시 로딩된다.
"오래 뒤 첫 로딩"은 사용자에게 자연스럽다(새로 불러오는구나).

## 카드 리렌더 최적화: React.memo

필터링·다음 페이지 로드 시 props가 불변인 기존 카드도 리렌더된다. `memo()`로 id 동일 시 리렌더를 차단하면 무한스크롤 누적 렌더가 크게 준다(예: 600→120회, 80% 감소). 재현 시나리오와 렌더 횟수 표를 근거로 첨부하면 설득력이 높다.

## SSR Prefetch + Suspense Streaming

CSR 데이터 페칭은 HTML→JS→API 3단계 waterfall이 생긴다.
서버에서 prefetch하고 Suspense로 스트리밍하면 JS 실행 전 콘텐츠를 제공하고 이미지 로딩 시점을 앞당긴다.
서버 부하가 늘지만 "사용자 디바이스 성능은 통제 불가, 서버는 스케일링으로 대응 가능"으로 정당화. App Router의 Suspense Streaming은 셸을 블로킹 없이 먼저 보내 Pages Router 시절 "SSR 대신 CSR" 트레이드오프를 없앤다.

## 부분 실패 격리: 데이터소스별 ErrorBoundary + Suspense

한 페이지에 독립적인 데이터 소스가 여럿이면(예: 카테고리 + 목록) 각각을 ErrorBoundary+Suspense 쌍으로 감싸 한쪽 실패가 다른 쪽을 죽이지 않게 한다.

## 무한스크롤 에러: 재요청 폭주 차단

다음 페이지 로딩이 실패하면 스크롤 조건이 재충족될 때마다 `fetchNextPage`가 폭주한다. `enabled = hasNextPage && !isFetchingNextPage && !isError`로 막는다(에러를 "더 없음"과 동일 취급).

## 리스트 이미지 최적화: srcset + CDN 리사이징

"몇 px 이미지를 요청할지" 결정 주체 3안 비교: ① JS 런타임 측정 ② next/image ③ srcset+sizes. srcset은 HTML에 포함돼 파싱 즉시 요청되고 리사이징을 CDN이 수행해 프론트 서버 부하·캐시 관리가 불필요. onError 폴백을 공통 이미지 컴포넌트에 두면 상품·배너·이벤트 이미지 전체에 일괄 적용된다.

## 스켈레톤: 원본 레이아웃 클래스 재사용

스켈레톤이 원본 카드의 레이아웃 클래스를 import하면 원본 변경 시 자동 반영돼 이중 관리가 사라지고 CLS도 방지된다.

## 검색: 대량 로컬 데이터 역색인 + URL 위임

수만 건 로컬 데이터 실시간 검색은 역색인(Inverted Index)으로 조회 비용을 상수화한다. 선택 결과는 URL Query String으로 다음 페이지에 넘겨 상태를 URL에 위임(딥링크·새로고침 보존).

## URL 파라미터 방어

필터·정렬 파라미터 방어는 사용자 오입력보다 "필터 정책 변경 후 과거 URL 유입"이 흔한 경우를 대비하는 것이다.

## 빈 목록 안내

빈 그리드만 보이면 로딩 중인지 진짜 없는지 구분이 안 된다 → 명시 메시지로 상태를 안내한다.

## UI 위계·엣지 사전조사

레퍼런스 서비스(지마켓 등)를 참고해 정보 위계(가격·이름 > 나머지)를 정하고, 엣지케이스(최장 이름 길이→말줄임 필요 여부, 가격 자릿수 콤마)를 구현 전 조사해 선반영하면 재작업이 준다.
