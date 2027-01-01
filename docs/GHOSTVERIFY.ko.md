<!-- translation-source: docs/GHOSTVERIFY.md -->
[영문 원문](GHOSTVERIFY.md)

# GhostVerify로 GFB30 제어 프로그램 검사하기

GhostVerify는 독립적으로 관리한 규칙에 후보 프로그램을 대조하고, 실패한 입력을
찾아 다시 실행하는 개발 호스트 도구다. 검증 계획은 실행 프로그램, 바이트코드
형식, 설치 프로그램, 설정, 펌웨어를 바꾸지 않는다. `requested`와 `safe`는
VM에서 관측한 논리 값이다. 정지 요청만으로 실제 펌프 정지를 확인할 수 없다.
[출력 수명 주기](reference/04-sensors-constraints-control.md#47-requested-safe-applied-confirmed)를 참고한다.

## 수위 단절 사례로 시작하기

Language 저장소에서 잠금 파일에 맞춰 Node 의존성을 설치하고 정식 로컬 빌드를
사용한다. `npm test`는 WASM의 Rust VM을 포함한 호스트 도구를 빌드하고 검증한다.
저장소의 빌드 번호 발급기와 Rust `wasm32-unknown-unknown` 대상이 필요하다.
일치하는 완료 빌드가 있으면 재사용한다. CLI와 증명 검사기는 런타임을 내려받지 않는다.

```sh
node tools/ghostverify.mjs example loss > build/loss.json
node tools/ghostverify.mjs compare build/loss.json > build/failure.json
```

두 번째 명령은 의도한 결함을 찾아 종료 코드 **1**을 낸다. 기준판은 단절 시 OFF를
요청하지만 후보는 이전 ON 상태를 유지한다. 2,000ms에 두 VM의 고장 목록은 모두
비어 있다. `runs[0].scans[2].sensor.level.quality`는 `Disconnected`,
`stateBefore.run`과 `safeVirtualIntent.pump`는 `true`다. 기준판의
`baselineScans[2]`에서는 펌프가 `false`다.

```sh
node -e 'const r = require("./build/failure.json"); console.log(JSON.stringify(r.counterexample.replay))' > build/witness.json
node tools/ghostverify.mjs replay build/witness.json
node tools/ghostverify.mjs example grid | node tools/ghostverify.mjs explore > build/grid.json
node tools/ghostverify.mjs example model | node tools/ghostverify.mjs model > build/model.json
```

같은 위반이 재현되면 `replay`는 `status:"violated"`와 함께 종료 코드 0을 낸다.
남은 동작 번호는 `[0,1,4,5,6]` 다섯 개다. 여기서 단절을 지우면 전제에 도달하지
않는다. `grid`는 명시한 이력 4개와 자동 생성한 80건을 검사한다. `model` 예제는
공정성 가정이 없으면 B가 공용 펌프를 영원히 기다릴 수 있어 의도적으로 1을 낸다.

## 명령과 결과

`node tools/ghostverify.mjs COMMAND [FILE|-]` 또는 `npm run --silent ghostverify -- COMMAND`를 쓴다.
기본 입력은 표준 입력의 JSON이며 `--help` 외에는 JSON을 출력한다. 보고서에는 원문과
센서 자료 전체가 들어갈 수 있다. 로컬 근거로 보관하고 공유하기 전에 검토한다.

| 명령 | 입력 | 결과 |
|---|---|---|
| `check` | 검증 요청 | 선택한 스캔의 규칙별 결과 |
| `compare` | `candidate`가 있는 요청 | 기준판과 후보, 관측 차이, 검토할 변경 |
| `explore` | `generate`가 있는 요청 | 한정한 조합 탐색, 검사 범위와 실제 입력값 |
| `replay` | `counterexample.replay` | 새로 실행한 결과와 `reproduced` |
| `batch` | 순서 있는 요청 1~1,024개 배열 | 프로세스 내 세션 하나와 판본별 보고서 |
| `model` | [유한 모델 요청](FINITE-MODELS.ko.md) | 도달성, 안전, 교착, 공정한 진행성과 선택한 예제의 재생 |
| `prove` | 증명 요청 | 지원하는 원문·산출물 한 쌍에 대한 검사된 증명서 |
| `recheck` | 고정한 검증 대상과 증명서 | 증명 재생성과 커널 재검사 |

종료 코드 0은 `satisfied`, `pass`, `proved` 또는 재현 성공이다. 1은 `violated`나
`fail`, 2는 미완료·미지원·입력 오류·재생 불일치·도구 오류다. 한도에 걸려도 확인한
위반은 남을 수 있다. `outcome`, `coverage`, 규칙별 결과와 `reviewRequired`를 함께
확인한다. 요청 수용 오류는 표준 오류로 출력한다. [ghostverify.mjs](../tools/ghostverify.mjs)에서
`verifyProgram`, `createVerificationSession`, `replayCounterexample`, `checkModel`,
`proveProgram`, `recheckProof`를 가져올 수 있다. JS API는 잘못된 검증·모델 요청에
예외를 내며, 증명 API는 단계와 함께 `unknown`을 반환한다.

## 요청과 독립적인 검증 계획

`example grid`로 편집할 요청을 출력한다. 최상위 형식은 `GhostFlow/verification-request-v1`이다.
`program`에는 `.ghost.md`로 끝나는 `filename`, 전체 `source`, 선택적인 컴파일러 입력
`sourceClosure`와 `intentEvidence`를 넣는다. GFB30 제어 프로그램과 `plan`,
`scenarios`와 `generate` 중 하나 이상을 지정한다. 각 `GhostFlow/scenario-v1`은
처음부터 독립 실행한다. 마지막 동작이 스캔인 개루프 이력을 쓴다. 플랜트와 사용량
회계 시나리오는 범위 밖이다. 비교할 때 `includeScans:true`를 주면 양쪽 이력을 담는다.

다음은 가상 출력 하나를 검사하는 완전한 계획이다. `when`을 생략하면 모든 확정
스캔이 대상이다. `after`를 넣으면 직전 스캔이 해당 식을 만족한 전이만 고른다.
두 번째 규칙은 운전 직후 단절이 실제로 일어났는지까지 요구한다.

```json
{
  "format": "GhostFlow/verification-plan-v1",
  "rules": [
    {
      "id": "stop-on-fault",
      "when": { "field": "sensor.level.ok", "eq": false },
      "then": { "op": "same-scan", "test": { "field": "safe.pump", "eq": false } }
    },
    {
      "id": "loss-while-running",
      "after": { "field": "safe.pump", "eq": true },
      "when": { "field": "sensor.level.quality", "eq": "Disconnected" },
      "then": { "op": "same-scan", "test": { "field": "requested.pump", "eq": false } }
    }
  ]
}
```

규칙마다 서로 다른 `id` 문자열을 지정한다. `minTriggers` 기본값은 완료한 모든
사례를 합쳐 1이다. 다른 사례를 합쳐도 전제에 도달하지 않으면 `unknown`이다.
한 사례에서 열린 의무를 다음 사례에서 충족할 수 없다. `firstTrigger`는 요청 순서를
따르고 `shortestTrigger`는 관측한 전제 도달 동작 번호가 가장 작은 사례를 고른다.
관수 계획은 초기 상태, 매 스캔 확정한 다음 상태, 건조·습윤 경계, 양쪽 유지 상태,
물 부족과 복구까지 검사한다. 첫 요청은 맞지만 운전 상태 기억을 잃은 후보도 검출한다.

선택적인 `plan.binding`은 `sourceDocumentSha256`과 `bytecodeSha256`을 고정한다.
`rule.condition`은 `id`, `revision`, 조건 전체에 `intentConditionDigest`를 적용한
`sha256`으로 구성한다. 보고서에는 노드 참조, 해석·판단 지문, 기록된 확인 상태가
남는다. 시험 통과로 권한을 부여하거나 요구를 확인 처리하지 않는다.

## 관측과 시간

`field`에 `eq`, `ne`, `lt`, `lte`, `gt`, `gte` 중 하나를 쓴다. Bool과 품질은 같음과
다름만 비교한다. 수치는 `unit`에 선언 타입(예: `Percent`, `ms`)을 쓴다. `Int`와
`Number`에는 단위를 쓰지 않는다. `{"all":[...]}`, `{"any":[...]}`, `{"not":...}`로
조합한다. 값이 없으면 부정해도 미확정이다. 논리곱의 거짓 항이나 논리합의 참 항이
확인되면 그 식의 결과를 확정할 수 있다.

| 필드 | 의미 |
|---|---|
| `scan.index`, `scan.timeMs` | 0부터 시작하는 확정 스캔 번호와 감소하지 않는 논리 시각 |
| `sensor.NAME.ok`, `.quality`, `.value` | 전처리 결과. 고장 시 임시 값을 측정값으로 쓰지 않음 |
| `sensor.NAME.observed`, `.epoch`, `.id`, `.timestampMs`, `.sampleQuality` | 새 표본 수락 여부와 수락한 표본의 식별 정보·시각·원래 품질 |
| `stateBefore.NAME`, `stateAfter.NAME` | 실행 전후 타입이 확인된 상태 |
| `requested.NAME`, `safe.NAME`, `faults.count` | 제약 적용 전후 논리 출력과 VM 고장 수 |

제출한 표본과 수락한 표본의 출처 동작을 분리해 기록한다. 같은 번호로 단절을
재전송해 실행기가 무시했다면 단절로 세지 않는다. `Good`, `NotReady`, `Disconnected`,
`Invalid`, `Stale`은 서로 다르다. 유효기간 3초는 표본 이후 지난 시간이다. 고장 판정
뒤 추가 지연을 허용하지 않는다. 물리적 `applied`, `readback`, `confirmed` 주장과
타입을 확인할 수 없는 필드는 계획 문법에서 지원하지 않는다.

| `then.op` | 필요한 근거 |
|---|---|
| `same-scan` | 전제가 성립한 스캔에서 `test` 확인 |
| `previous` | 직전 스캔에서 `test` 확인. 첫 스캔이면 미확정 |
| `before` | 이전 스캔에 `test`가 있어야 함. 선택적인 `reset`은 기존 근거와 취소 스캔의 근거를 무효화 |
| `within` | 각 전제 발생부터 `ms` 끝점까지 한 번 이상 `test` 확인. 전제가 다시 성립해도 기한은 연장되지 않음 |
| `until` | 첫 `release` 전까지 `test` 유지. 해제 스캔은 제외하며 열린 이력은 미확정 |

3,000ms 기한에서 같은 3,000ms의 두 번째 스캔도 기한 내 응답이 될 수 있다.
더 늦은 시각이 있어야 미충족 기한이 확정된다. 중간에 값이 빠져도 기한 내 응답을
관측하면 해당 의무를 충족한다. 스캔 누락·시간 역행·실행 구간 변경은 연속성을
무효화한다. 독립 실행으로 재시작을 모델링한다. 실기 재부팅 전후의 영속성은 별도다.

## 변경 검토와 반례

기준 요청을 후보 편집 범위 밖에 둔다. 두 번째 `program`을 `candidate`로 제공하고
필요하면 `candidatePlan`도 넣는다. 규칙 삭제나 허용되지 않은 수정에는 기존 규칙을
유지한다. 새 규칙은 추가로 검사한다. `changes`에는 규칙 지문, 사라진 전제의 위치,
근거 누락, 연결한 의도·출력 제약·관련 센서 정책의 변경이 기록된다.
`assessment.conflicts`에는 같은 스캔에 직접 요구한 등식끼리의 충돌을 논리곱 안까지
최대 256건 표시한다. 일반적인 논리 일관성 판단과 우선순위 결정은 범위 밖이다.

의도한 변경은 각각 독립 검토한 이전·새 `ruleSha256`을 `allowChanges:[{id,from,to}]`로
지정한다. 제안 목록 전체를 그대로 승인에 복사하지 않는다. 삭제 승인이나 소스 제약
변경의 검토 해제에는 사용할 수 없다. 기한이나 최소 발생 횟수 변경을 허용해도
`when`과 `after`가 같으면 기존 전제의 발생 위치가 유지되는지 검사한다.
호출자 인증은 하지 않는다. 이전부터 있던 위반은
`runs[].differences`가 비어 있어도 실패한다.

`generate`에는 32비트 부호 없는 `seed`, `limit`, 유효한 시나리오 `template`, `axes`를
넣는다. 각 축은 `action` 번호와 `field`를 지정한다. 중복 없는 `values`, 양수 `step`
(기본 1)을 선택할 수 있는 숫자 경계 `around`, 또는 `atMs` 축에서 앞선 표본을 가리키는
`expiryOf` 중 하나를 쓴다. 각 조합의 표본 시각과 선언된 유효기간을 더한 시각을 기준으로
−1, 0, +1ms를 검사한다. `step`은 각 경계 양쪽에서 구별되는 값이 나와야 한다.
Bool과 품질 축은 기본값이 있다. 중복 없이 조합을 방문하며 보고서에는 틀과 실행별
실제 값을 축 순서대로 남긴다. `coverage.grid`는 선택(`selected`), 완료(`completed`),
거부(`rejected`) 건수를 구분한다. 지정한 유한 범위의 모든 조합에서 실행이 완료돼야
`complete`가 참이다.

`shrink:{maxAttempts:128,simplify:true}`는 새 VM에서 구간 삭제, 단일 동작 삭제,
값·시각 단순화를 시도한다. 전제와 위반 동작, 관련 센서 출처, 직전 스캔의 근거,
이전 상태·안전 출력, 관측값, 최초 위반 규칙을 보존한다. 출력만 검사하는 식이라도
해당 스캔의 고장은 남긴다. 후보에만 추가한 규칙은 기준판 판정이 없으며 기준판 자체의
규칙별 판정은 따로 보존한다. `before` 위반은 취소된 근거와 취소한 스캔도 남긴다.
재생의 `expected.baselineChecks`는 선택한 한 사례의 판정이다. 다른 사례를 합쳐야
최소 횟수를 충족할 때도 이 사례의 전제 발생 횟수를 `minTriggers`까지 보존한다.
반례 한 건의 재생으로 전체 조합의 검사 범위를 확인할 수는 없다. `single-deletion-fixed-point`는
허용한 단일 삭제로 더 줄지 않았다는 뜻이다. 전역 최단을 보장하지 않는다. 한도와
실행 오류는 별도로 표시한다. 재생 시 양쪽의 관련 프로그램, 매니페스트, 요청,
실행기, 이력과 실패의 식별 정보를 고정한다. 재생 요청과 원래 보고서를 함께 보관한다.

한도는 정규화한 요청 4 MiB, 시나리오당 256 KiB, 규칙 256개, 규칙당 식 노드 128개,
사례 512건, 스캔 8,192회, 축소 512회, 결과 8 MiB다. CLI는 입력 8 MiB, 일괄 보고서
32 MiB까지 받는다. 선택적인 `timeoutMs`(0~600,000)는 사례와 축소 시도 사이에 확인한다.
진행 중인 한 단계는 강제로 끊지 않는다. 거부된 사례, 한도 소진, 근거 누락으로 검사에
성공할 수 없다.

## 증분 검증

`const session = createVerificationSession()`으로 시작하고 판본마다
`await session.verify(request)`를 실행한다. 프로세스 안에서 크기를 제한한 항목만
재사용한다. 컴파일 키는 제출 내용 전체를 포함한다. 실행 키에는 현재 실행기, 원문,
매니페스트, import 전체와 시나리오가 들어간다. 단독 실행은 완료 빌드 기록과 WASM
지문을 검사한다. `npm test`에서는 `buildRecord.identityScope`가 검증 실행을 별도로 식별한다.

`verify`나 `verifyBatch`를 호출할 때마다 빌드 기록을 다시 읽고 파일 끝까지 WASM
바이트를 대조한다. `await session.verifyBatch(requests)`는 첫 비동기 대기 전에
요청 1~1,024개(합계 8 MiB 이내)와 실행기 한 개를 확정한다. CLI `batch`도 이 기능을
사용한다. 판본을 입력 순서대로 검사하며 결과 합계는 32 MiB로 제한한다. 검사 도중
실행기를 다시 빌드하면 다음 호출부터 반영할 수 있다. 바이트가 같으면
컴파일된 WASM 모듈을 공유할 수 있다. 프로그램별로 검증이 끝난 마지막 활성화 설정을
보관한다. 시나리오, 반례 축소 시도, 모델 경로마다 Rust VM 핸들·센서 처리기·스캔
이력을 새로 만든다. 재생을 마치고 핸들을 해제하면 컴파일된 WASM 모듈마다 4 MiB
이하의 유휴 인스턴스를 하나까지 보관한다. 새 재생을 시작할 때마다 해당 프로그램을
다시 적재하고 활성화한다. 동시 재생에는 별도 인스턴스를 사용하며,
VM 실행 단계에서 오류가 발생한 인스턴스는 해제할 때 폐기한다.

입력이 바뀌면 먼저 VM에서 재생한다. 규칙 판정 키는 규칙과 해당 규칙의 전체 관측
이력, 시간, 순서와 실행기를 포함한다. 마지막 값만 같아서는 부족하다. 제출 내용과 계획이
같으면 기준 규칙의 원문 연결을 재사용할 수 있다. 후보 규칙의 연결과 변경 허용 여부는
매번 새로 확인하고 미확정 결과는 다시 판정한다. `work`는 컴파일·실행·규칙
횟수를 분리한다. `reasons`와 최대 64개의 `examples`로 이전 관측과 일치하거나 달라진
이유를 설명한다. 이 진단 정보만으로 판정을 재사용할 수 없다.

단일 시나리오 요청을 그대로 반복하면 빌드·계획·실행 기록·규칙 판정·진단 항목이
모두 유효할 때 세션에서 완성된 보고서도 재사용할 수 있다(최대 32건, 합계 4 MiB
한도). 비교·생성·축소·시간제한이 있는 요청, 미완료 사례와 미확정 판정은 제외한다.
반환된 보고서를 수정해도 다음 결과에는 영향이 없다. `verifyProgram`은 매번 검증
캐시를 비운 상태에서 시작한다.

`node tools/verification/benchmark.mjs`로 서로 다른 원문 1,000개에 대해 최초 위반과
미확정 사유까지 새 실행과 대조한다. 지연 시간 측정은 25채널 제어 4개, 조건별 30회,
같은 새 실행·예열 입력에서 단일 입력이나 공용 예산을 변경한다. 중앙값, p95와 프로세스
최대 상주 메모리를 보고한다. 호스트에서 측정한 값이다.

## 증명과 독립 재검사

공식 Lean 4.19.0 릴리스(`6caaee842e94`)를 `PATH`에 둔다. 프로필마다 고정된 정리군을
검사한다. `GhostFlow/proof-request-v1` 입력에는 `profile`, `program:{filename,source}`,
선택적인 정규 `gfbBase64`를 넣는다. 바이트를 제공하면 실제 컴파일 결과와 일치해야 한다.

```sh
node tools/ghostverify.mjs example irrigation | node tools/ghostverify.mjs prove > build/pump-proof.json
node -e 'const p = require("./build/pump-proof.json"); console.log(JSON.stringify({format:"GhostFlow/proof-recheck-v1",expected:p.target,certificate:p.certificate}))' > build/pump-recheck.json
node tools/ghostverify.mjs recheck build/pump-recheck.json
node experiments/gfb30-profiles/verify.mjs --evidence-dir build/gfb30-profiles
```

예제의 `expected`는 로컬에서 성공한 증명으로부터 얻는다. 실제 검토에서는 검사할
증명서와 별개로 그 대상을 보관한다. 프로필, 파일명과 원문·바이트코드·증명 SHA-256을
지정한다. `prove`는 `compilerAdmission:"compiled-and-matched"`를 기록한다.
`recheck`는 신뢰하는 로컬 틀에서 증명을 다시 생성하고 증명서 전체를 대조한 뒤 커널을
다시 실행한다. `compilerAdmission:"not-repeated"`로 표시하며 제품 컴파일러나 Rust
로더가 다시 수용했다고 주장하지 않는다. 전달받은 Lean 텍스트는 실행하지 않는다.
이전 커널 결과는 캐시하지 않는다.

| 프로필 | 주요 증명 의무 |
|---|---|
| [bool](GFB30-BOOL-PROOF.ko.md) | Bool 상태 하나와 요청 출력, 선택적인 복구 센서 |
| [elapsed](GFB30-ELAPSED-PROOF.ko.md) | 정수 밀리초 시계, 구간 초기화, 비교와 제한된 binary64 산술 |
| [irrigation](GFB30-IRRIGATION-PROOF.ko.md) | 처리된 퍼센트 임계값, 고장, 운전 상태와 요청 펌프 |
| [safety](GFB30-SAFETY-PROOF.ko.md) | Bool 연동 제약, 요청·안전 출력과 제약 충족 |

증명서에는 범위, 독립 실행 가능한 Lean 원문 전체, 입력 바이트, 정리 이름과 커널 정책을
담는다. 허용 공리는 `propext`, `Quot.sound`, `Classical.choice`뿐이다. 의무 누락,
다른 공리, 미완성 증명, 미지원 프로그램, 불일치와 도구 실패는 `unknown`이다.
커널 단계의 시간 한도는 180초다. 통합 시험은 결과 기록을 분리하고 의도적으로 잘못된
명제도 검사한다. 호스트 시험은 실제 WASM을 별도로 실행한다. 원문·모듈 한 쌍의 증명은
지정한 모델과 가정에 한정된다. 남은 컴파일러·런타임 대응은
[#658](https://github.com/callin2/ghostflow-language/issues/658)에서 추적한다.
유한 표본이나 논리 값에 대한 증명을 실제 장치 작동 근거로 쓰지 않는다.
