# 컴포넌트 전용 디자인 점검 항목

디자이너가 피그마로 전달한 컴포넌트 시안을 검토할 때 추가로 확인하는 항목.

## 1. Best Practice 확인

유사 컴포넌트의 best practice를 확인하여 시안과 비교한다.

- [MUI Components](https://mui.com/material-ui/getting-started/)
- [Material Design 3 Components](https://m3.material.io/components)

시안이 표준 패턴과 다를 경우, 의도된 차이인지 확인한다.

## 2. 디자인 토큰

**신규 컴포넌트**에 토큰에 없는 값이 쓰였으면, 의도인지 디자이너에게 물을 질문으로 적는다.

## 3. 시안에서 보이는 변형

컴포넌트의 변형을 시안에서 추출해 page.md에 적는다.

- 시안에 표현된 variant(변형)가 몇 가지인가? (size, color, state 등)
- 선택적으로 보이는 요소가 있는가? (아이콘 유무, 서브텍스트 유무 등)
- disabled / loading 등 상태별 시안이 존재하는가?
