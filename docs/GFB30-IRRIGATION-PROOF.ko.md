<!-- translation-source: docs/GFB30-IRRIGATION-PROOF.md -->
[English](GFB30-IRRIGATION-PROOF.md)

# GFB30 관수 증명

한 번 실행할 때 Pump 문서 한 개와 그 문서를 컴파일한 GFB1 형식 30 산출물을
검사한다. 정본 예제는 [`bridge.mjs`](../experiments/gfb30-irrigation/bridge.mjs)의
`example`이다. 물이 있을 때 토양수분이 30% 미만이면 시작하고 45% 이상이면
멈춘다. 정확히 30%일 때는 이전 상태를 유지한다. 수위가 0이거나 어느 한쪽
센서라도 고장이면 해당 스캔에서 `run'`과 요청 출력 `pump`를 false로 만든다.
따라서 중간 구간에서 복구하면 정지를 유지한다.

## 재현

도구 의존성을 설치하고 저장소 루트에서 실행한다.

```sh
node --test tests/gfb30-irrigation-proof.test.mjs
node experiments/gfb30-irrigation/check-kernel.mjs
```

첫 명령은 JS 브리지를 검사한다. `PATH`에 Lean 4.19.0을 등록하고 실행하는
두 번째 명령은 컴파일한 예제 5개를 검증하고, 원문 바이트·비교 명령·정책을
각각 바꿨을 때 Lean이 실패하는지 확인한다. 28/45의 단일 파일 증명을 보려면:

```sh
node --input-type=module <<'JS' > Pump.lean
import { compileSource } from './tools/toolchain.mjs';
import { example, prepareProof } from './experiments/gfb30-irrigation/bridge.mjs';
const source = example.replaceAll('30%', '28%');
const filename = 'pump.ghost.md';
const { bytes } = await compileSource(source, { filename });
console.log((await prepareProof({ source, filename, bytes })).lean);
JS
lean Pump.lean
```

Lean 4.19.0에서 종료 코드와 모든 `#print axioms` 결과를 확인한다.
파일 생성만으로는 증명이 성립하지 않는다. 고정 Lean 틀에 삽입되는 값은
십진수 바이트와 정수 임계값뿐이다. 파일명은 외부 메타데이터다.

## Lean이 검사하는 내용

1. `sourceAccepted`는 십진수 임계값을 읽고 설명, 두 센서 선언, 조건, 상태,
   출력과 마지막 LF까지 모든 UTF-8 바이트를 검사한다. 설명과 코드 양쪽에서
   `0 < low < high ≤ 100`을 만족하는 같은 정수로 바꾼 경우만 지원한다.
   다른 표기나 프로그램은 거절한다.
2. `targetAccepted`는 전체 파일 구조를 읽고 길이로 식을 분리한다. 짧은 명령과
   리틀 엔디언 binary64 리터럴을 해석하고 두 임계값, 모든 분기와 Result 위치,
   정확한 출력과 파일 끝을 확인한다. 실행하지 않는 바이트도 검사한다.
3. `oneStep`은 이전 상태와 처리된 입력 쌍이 임의일 때 해당 식의 스택 해석기를
   명령 64개 한도에서 계산한다. `anyFiniteTrace`는 원문과 산출물의 실행 이력이
   성공하며 서로 같고 프레임마다 관측 하나를 낸다고 증명한다. 양쪽 판독기는
   `pump <- run'` 직접 연결을 요구한다. 문서는 `run`을 false로 초기화하며
   정리는 임의의 시작 상태까지 포괄한다.
4. `ordered`, `start`, `hold`, `stop`, `empty`, `levelFault`, `soilFault`는
   임계값 순서, 두 경계에서의 등호, 수위 0과 두 센서의 Disconnected, Stale,
   Invalid, NotReady 조합 전체를 다룬다.

## 신뢰 범위

정규화한 비음수 binary64 비트 패턴을 0부터 `0x4059000000000000`(100)까지
순서대로 비교한다. 비정규수와 소수도 포함한다. 음의 0은 0으로 바꾼다.
정수 임계값은 편향 지수와 정확한 유효숫자 연산으로 표현한다. 이 범위에서
부호 없는 정수의 순서가 IEEE 비교와 일치한다는 점, 센서 전처리와 고장 매핑,
제한된 명령 집합의 해석은 모델의 가정이다. Result 메타데이터는 인코딩을 확인하고
스택 계산 뒤 버린다. 일반 부동소수점 연산, 범위 밖 데이터, 원시 표본 시각,
진단이나 다른 프로그램은 증명하지 않는다.

커널은 제공된 각 쌍을 두 제한된 모델로 검증한다. 컴파일러나 Rust/WASM VM
구현 전체의 정확성은 별도 검증 대상이다. 입력 전달, 증명 틀과 Lean 커널도
신뢰 범위에 든다. 결과는 논리 상태와 요청 출력까지만 다룬다. 중재, 안전 의도,
물리 적용과 피드백에는 별도 근거가 필요하다.
