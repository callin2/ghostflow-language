<!-- translation-source: docs/FINITE-MODELS.md -->
[영문 원문](FINITE-MODELS.md)

# 유한 제어 모델 검사

`tools/verification/model.mjs`의 `await checkModel(request)`는 행동을 자유롭게
선택하고 각 상태·행동의 결과가 하나로 정해진 표를 검사한다. JSON 모델은 호스트에서
실행한다. 내장 예제 5개는 GhostFlow 정본 소스도 컴파일하고 WASM의 Rust VM에서
표를 재생한다. 예제는 먼저 저장소의 공식 `npm run build:wasm`으로 빌드한다.
재생 시 로컬 빌드 기록·리비전·WASM 지문을 확인하며 런타임을 내려받지 않는다.
공식 검증 중 `identityScope: "verification-run"`은 진행 중인 검증 실행을 식별하며
실제 WASM 지문을 따로 기록한다. 단독 재생은 완료된 `wasm-build` 기록을 확인한다.

저장소 루트에서 실행한다.

```sh
node --input-type=module -e 'import {checkModel} from "./tools/verification/model.mjs"; const r=await checkModel({example:"pump",fairness:[]}); console.log(JSON.stringify([r.checks.at(-1),r.vm.witnesses],null,2))'
node --test tests/verification-model.test.mjs
```

첫 명령은 `waitingB`에 도달하는 경로와 B에 펌프를 넘기지 않는 반복 구간을
보여 준다. 기본 가정(`{"example":"pump"}`)에서는 `release`가 계속 가능하면
언젠가 실행되므로 이 반복 구간이 제외된다.

## 요청

```json
{
  "model": {
    "initial": "waiting",
    "states": ["waiting", "served"],
    "actions": ["wait", "serve"],
    "transitions": [
      {"from":"waiting","action":"wait","to":"waiting"},
      {"from":"waiting","action":"serve","to":"served"},
      {"from":"served","action":"wait","to":"served"},
      {"from":"served","action":"serve","reject":true}
    ],
    "safety": [{"id":"hold","when":["served"],"action":"wait","forbid":["waiting"]}],
    "progress": [{"id":"service","when":["waiting"],"goal":["served"]}]
  },
  "fairness": [{"kind":"weak","action":"serve"}]
}
```

- `states`와 `actions`에는 각각 공백뿐인 문자열과 중복을 제외한 문자열이 하나
  이상 필요하다. 도달한 상태마다 행동별로 한 행씩 적는다. `to`는 실행 가능한
  전이이고 `reject:true`는 명시적 거부로, 실행 경로와 활성 행동에서 제외한다.
  모든 행이 있고 전부 거부하면 교착이다. 누락한 행은 `missing`에 기록하고 결과는
  `unknown`으로 둔다. 중복 행, 알 수 없는 이름·필드, 잘못된 요청은 예외를 낸다.
  입력 한도는 정규화한 JSON 4 MiB, 깊이 32, 상태·행동 조합 100,000개다.
- `safety`와 `progress`는 선택 배열이며 속성 ID는 서로 달라야 한다. 안전 규칙은
  나열한 상태를 금지하고 `when`으로 검사할 상태를 한정할 수 있다. `action`이
  있으면 `when`(기본 전체)에서 해당 행동으로 합법적으로 이동한 목적지를 검사한다.
  `action` 대신 `allActions:true`를 지정하면 모든 합법 전이를 검사한다. 모터 규칙은
  모든 행동에서 정방향에서 역방향으로, 역방향에서 정방향으로 직접 바꾸는 전이를 금지한다.
  진행성은 공정한 모든 무한 경로에서 `when`에 도달할 때마다 그때 또는 이후에
  `goal`에 도달한다는 뜻이다. 전제에 도달하지 못하거나 어느 전제 상태에서도
  공정한 무한 경로가 이어지지 않으면 `unknown`이다. 교착은 별도로 검사한다.
  `premises`는 일치하는 서로 다른 상태 또는 합법 전이 수다.
- 사용자 모델에서 `fairness`의 기본값은 `[]`이며 행동마다 한 항목만 허용한다.
  무한 경로에서 약한 공정성은 어느 시점부터 계속 가능한 행동이 무한히 자주
  실행될 것을 요구한다. 강한 공정성(`"strong"`)은 무한히 자주 가능한 행동에
  같은 요구를 한다. 환경에 관한 가정이며 경과 시간의 상한을 보장하지 않는다.
- 선택 정수 `maxDepth`(전이 수, 최소 0)와 `maxStates`(최소 1)는 큰 값이라도
  지정하면 한정 탐색으로 표시한다. 한정 또는 미완전한 보고서는 관찰한 위반을
  남기되 전체 결과를 `unknown`으로 두고 진행성 검사와 VM 재생을 생략하며
  `unreachable`을 제공하지 않는다. 도구·빌드 오류는 예외를 낸다.

반복 탐색량과 보고서 크기를 제한하기 위해 식별자는 JSON 이스케이프 후 따옴표를
제외한 UTF-8 128바이트까지, 규칙은 64개, 공정성 가정은 16개, 반례 전체 전이는
100,000개까지 허용한다. 안전 규칙 수 `S`, 진행성 규칙 수 `P`, 공정성 가정 수
`F`에 대해 `상태 수 × 행동 수 × (S + P × (1 + F)²)`는 1,000,000 이하여야 한다.
초과하면 예외를 낸다. 계산량을 구조적으로 한정하며 실제 시간과 메모리는 호스트에
따라 달라진다. VM 반례 재생에는 전이별 시험과 별도로 분기 검사를 포함한 최대
512개 경로를 배정한다. `witnessPaths`가 한도를 넘으면 `witness-replay-limit`으로
표시하고 모든 반례 재생을 생략하되 전이별 시험 결과는 유지한다. 이미
불일치로 실패가 확인된 경우를 제외하면 `vm.status`는 `unknown`이다.
`modelStatus`는 따로 확인한다.

## 근거 읽기

너비 우선 탐색은 `reachable`, 최단 경로의 `predecessors`, `legal`, `rejected`,
`deadlocks`를 기록한다. 선행 전이를 `initial`까지 거슬러 올라가면 경로를 복원할
수 있다. `complete`는 탐색의 완결성만 나타낸다. `checks[].result`는 `satisfied`,
`violated`, `unknown`이고 `status`는 `pass`, `fail`, `unknown`이다. 완전한 탐색에서
모델 위반이나 VM 불일치가 있으면 실패한다. 예제의 `modelStatus`와 `vm.status`를
따로 확인한다.

진행성 검사는 전제 상태에서 목표를 거치지 않고 도달하는 강연결 요소를 찾는다.
행동이 가능한지 판단할 때 요소 밖으로 나가는 전이도 센다. 강한 공정성이 걸린
행동이 가능하지만 내부에서 실행될 수 없다면 가능한 상태를 제외하고 다시 찾는다.
위반 시 `counterexample`에는 유한한 시작 경로 `prefix`와 공정성에 필요한 지점을
전부 거쳐 돌아오는 비어 있지 않은 `loop`가 담긴다. 모델에서 반복 구간을 무한히
반복하면 된다. 안전·교착의 유한 반례에는 시작 경로만 있다.

## GFB30 재생

| `example` | 정책 | 합법 / 거부 | 기본 약한 공정성 |
|---|---|---:|---|
| `irrigation` | 30 미만 시작, 45 이상 정지, 사이는 유지. 수위 0 또는 수위·수분 단절 시 정지. | 24 / 2 | `full-dry` |
| `valve` | 열기·유지·닫기, 잠긴 상태의 열기 요청 거부. | 6 / 2 | `close` |
| `motor` | 방향을 바꾸기 전에 정지. | 10 / 2 | `stop` |
| `pump` | A가 공용 펌프를 놓을 때까지 B가 대기. | 13 / 3 | `release` |
| `sequence` | 첫 단계 시작, 둘째 단계 진행, 정지. | 6 / 3 | `advance` |

`variant` 기본값은 `normal`이다. `defect`는 프로그램에 결함을 넣는다(관수는 수위
단절 시 운전 유지). `accept-rejected`는 거부 신호를 없앤다. `fairness:[]`는 기본
가정을 없앤다. 독립적인 전이표를 대조하려면 `example`과 `model`을 함께 지정하되
예제의 상태 순서·초기 상태·행동 집합을 유지한다. `tools/verification/model-examples.mjs`의
`controlExample("pump").model`로 표를 얻을 수 있다. 호출마다 상태 목록, 안전 규칙,
기대 출력 데이터를 독립적으로 제공하므로 반환된 예제를 편집해도 다른 호출의
기준값은 유지된다. VM 재생은 고정된 이 프로그램과
입력 대응만 지원한다.

매 시험은 새 VM에서 최단 이력을 거쳐 행동 하나를 검사한다. 다른 진입 이력이 있으면
하나 더 검사한다. 표본은 epoch 1, ID 1부터, 0초부터 1초 간격이다. 관수는 수위
1·0·단절과 수분 28·35·45·단절을 쓰며 수위 −1은 거부할 강제 명령을 나타낸다.
나머지 예제는 원래 표의 행동 순번을 0부터 명령으로 쓴다. 거부는 `denied`가 참이고
단계와 구동기 의도가 유지되는 성공한 스캔이다. 거부 스캔의 반복은 진행성 모델
범위에서 제외한다.

`vm`은 식별 정보, 표본 대응, 시험, 불일치, 반례 재생을 기록한다. `vm.witnesses`의
`pathMatched`는 시작 경로와 진행성 반례에서 두 번으로 계획한 반복 구간의 일치 여부다.
재생은 첫 불일치에서 멈춘다. `matched`는 다음 분기 검사(`probes`)까지 일치해야 참이다.

- 교착은 시작 경로를 거친 후 모든 행동을 하나씩 시도해 실제 거부되는지 확인한다.
- 진행성은 반복 구간에서 실행된 행동의 발생을 경로에서 확인한다. 실행되지 않은
  공정성 대상 행동은 두 번의 반복 구간 내 모든 지점에서 따로 시도한다. 약한
  공정성에서는 해당 행동이 적어도 한 지점에서 불가능해야 하고, 강한 공정성에서는
  모든 지점에서 불가능해야 한다. 분기마다 새 VM에서 같은 이력을 재생한다.
  `enabled`는 오류 없이 요청·안전 출력의 `denied` 신호가 일치할 때 판정하며
  확인할 수 없으면 null이다.

행동 가능 여부가 같아도 매 단계의 이전·이후 단계 값, `requested`, `safe`, 오류가
전부 일치해야 한다. 유한 반례의 일치로 무한 반복을 증명할 수 없다. 재생 불일치가
있으면 추상 모델의 위반이 VM에서 사라질 수 있다. 유한 대조만으로 임의의 이력,
숨은 상태, 센서 범위, 타이머, 물리 출력의 동등성을 보장할 수 없다. 제어기에 관한
결론을 내리기 전에 미래에 영향을 주는 모든 기억을 상태 ID에 포함한다.
