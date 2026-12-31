<!-- translation-source: docs/GFB30-SAFETY-PROOF.md -->
[English](GFB30-SAFETY-PROOF.md)

# GFB30 Bool 출력 안전성

이 실험은 개별 원문·모듈 쌍이 [Reference §4.7](reference/04-sensors-constraints-control.md#47-requested-safe-applied-confirmed)의
Bool 규칙을 지키는지 검증한다. 기준 커밋은 `3b40fd0a`다. 컴파일러와 VM을 수정할 필요가 없다.

## 재현

Node 의존성과 기존 release WASM이 있는 저장소 루트에서 실행한다.

```sh
node --test tests/gfb30-safety-proof.test.mjs tests/gfb30-proof-runtime.test.mjs
# With Lean 4.19.0 on PATH:
node experiments/gfb30-safety/check-kernel.mjs
```

첫 명령은 Lean 없이 실행한다. 두 번째 명령은 `compileSource`로 예제를 컴파일하고
`lean --stdin`으로 독립 파일을 검사한다. 정상 증명과 함께 제약 삭제·역전, 출력 연결 변경,
잘리거나 뒤에 데이터가 붙은 모듈, 식 바이트 증거 변경, 안전하지 않은 결과 등 의도적으로
거짓인 명제를 커널이 거부하는지 확인한다.

## 정확한 문법 범위

[bridge.mjs](../experiments/gfb30-safety/bridge.mjs)의 `example`을 서식 기준으로 쓴다.
`.ghost.md`는 마지막 LF까지 포함하는 ASCII 문서다. 정확한 `<!-- ghostflow:gfb30 -->`
표시와 `ghost` 코드 블록 하나만 두며 산문은 없다. 선언마다 두 칸을 들여쓰고 예제의
띄어쓰기와 아래 순서를 지킨다.

1. control 하나에 `input`과 `output`을 각각 한 줄에 묶어 선언한다. 양쪽에 같은 수의
   Bool 포트를 두 개 또는 세 개 둔다. 이름은 ASCII 영문자로 시작하고 이후 영문자,
   숫자, 밑줄을 쓰며 전체 길이는 24자 이하다. 포트 이름은 서로 다르다. 브리지와
   Lean은 각각 [§1.3](reference/01-source-and-syntax.md#13-어휘)의 공통 금지 목록으로
   예약어, 제거된 표기, 내장 타입과 callable 등을 검사한다. 문맥 단어 `import`는 이름으로
   허용한다. `parameter`처럼 선언을 시작하는 단어는 입력 이름으로 쓸 수 있지만 출력
   대입문을 시작할 수 없다. 밑줄로 시작하는 이름은 이 범위에서 제외한다.
2. `pump <- start |> recover(false);`처럼 각 출력을 순서대로 대응하는 입력에 연결한다.
   여기서 명령은 참·거짓·오류 중 하나인 독립적인 논리 입력이다. 포트가 두 개면 프레임의
   세 번째 칸은 무시한다. 유지 상태, 시간 동작, 명령 결과 프로토콜은 없다.
3. 서로 다른 두 출력에 대한 `require pump => valve;` 또는
   `require !(forward && reverse);` 규칙을 한 개에서 네 개까지 쓴다. 여러 규칙에서
   출력을 공유할 수 있다. `mutex(...)` 등 다른 표기는 범위 밖이다.

## Lean이 검사하는 내용

`prepareProof({source,filename,bytes})`는 입력 쌍을 사전 검사하고 Lean 텍스트를 만든다.
그 텍스트를 커널로 검사해야 정리가 성립한다. 이름과 두 바이트열은 숫자로 넣는다.
`GFB30Safety.preservation`에는 증거로 재구성한 정규 문서 전체와 GFB1 형식 30 직렬화
전체가 각각 주어진 바이트열과 같다는 명제가 들어간다. Lean은 식별자, 인덱스, 개수,
생성 입력 레일, 능력 조건, 길이, 빈 구역, 식 블록과 규칙 순서를 확인한다. 정확한
재구성으로 검증하며 임의의 Markdown 파서나 범용 GFB 로더를 구현하지 않는다.

문서, 원문 평가와 최종 안전 검사에는 **원문 규칙 전체**를 유지한다. 직렬화와 대상 실행에서는
`encodedRules`가 연속된 동일 규칙을 한 항목으로 합친다. mutex도 종류와 피연산자 두 개의
순서까지 같아야 한다. 떨어져 있는 중복이나 역순 쌍은 별개로 유지한다. `pair` 예제에
`require pump => valve;`를 연달아 두 번 쓰면 한 규칙(369바이트)으로 컴파일된다.
두 항목을 유지한 모듈(385바이트)은 검증에 실패한다. mutex도 똑같이 검사한다.
`all_encoded`는 임의의 Bool 판정 함수를 모든 규칙에 적용한 결과가 변환 전후에 같음을
리스트 귀납으로 증명한다. 여기에는 같은 스냅샷에서 각 출력의 허용 여부를 판정하는 검사와
최종 출력이 모든 제약을 만족하는지 확인하는 검사가 포함된다.

원문 모델은 같은 후보 스냅샷에서 각 비트에 모든 규칙을 적용한다. 변화가 있는 라운드마다
참인 비트가 최소 하나 사라지므로 출력 수만큼 반복하면 충분하다. 대상 모델은 세 분기가
정확히 일치하는 `recover(false)` 블록만 인식한다. 품질 플래그와 값 슬롯을 읽고 이름별
차단 그룹을 모아 동시에 끄며 안정되거나 VM 반복 상한에 이를 때까지 반복한다. 결과
기록 위치 바이트는 검사하고 추적 메타데이터는 관측에서 제외한다. 커널 계산으로 프레임
27가지를 모두 검사한다. 리스트 귀납으로 빈 이력을 포함한 임의 길이 유한 이력에서 선언
순서의 요청·안전 출력 벡터가 각각 같음을 보인다. 선언 순서는 모델 벡터와 바이트코드
필드에만 해당한다. WASM 관측은 출력 이름으로 조회하며 객체 키 순서를 보장하지 않는다.
모든 안전 출력은 모든 규칙을 만족하고
요청하지 않은 출력을 켜지 않는다. `#print axioms`로 각 증명의 의존성을 표시한다.
이력 증명은 표준 `propext`와 `Quot.sound`를 사용한다.

## 관측 경계

Node 시험은 별도로 기존 WASM에서 예제의 27가지 프레임을 실행한다. 모든 요청이 참이면
mutex가 `pump`와 `gate`를 함께 끄고 다음 라운드에 `valve`가 꺼진다. `requested`,
`safe`, 제약 `faults`, 위반 라운드를 각각 확인한다. 입력 오류는 값이 참인 무효 표본으로
대표한다. 오류 종류, 추적 메타데이터, 호스트 표본 수집과 Rust 구현은 정리 범위 밖이다.
성공한 스캔도 제약 오류를 보고할 수 있다. 명령 결과, 물리 적용과 독립 확인에는 각각
별도 증거가 필요하다. [물리 실행 순서](LLM-TOOLCHAIN-ARCHITECTURE.md#physical-driver-and-device-boundary)를 참조한다.
