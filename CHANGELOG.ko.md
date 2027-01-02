<!-- translation-source: CHANGELOG.md -->
[영어 원문](CHANGELOG.md)

# 변경 기록

## 2027-01-02 — GFB30 패키지의 간단한 하드웨어 프로필 선언

[하드웨어 프로필 선언](docs/reference/01-source-and-syntax.md) 관련 오류를 수정했다
([#555](https://github.com/callin2/ghostflow-language/issues/555)).
`buildPortablePackage(source, target, { filename, signers, hardwareProfiles })`가
지정한 프로필을 컴파일러에 전달한다. 이전에는 프로필을 제공해도 누락 오류가 발생했다.
패키지를 다시 열 때도 같은 프로필을 지정한다. `tests/portable-package.test.mjs`에서
원문과 바이트코드가 유지되고 프로필 누락과 불일치가 거부되는지 확인한다.
패키지 형식은 그대로다.

## GFB30 선택 센서에 따른 전략 선택

기본 GFB30 제어 프로그램은 시작할 때 설치된 장치에 맞는 전략을 선택한다. 선택 센서가 없으면 기본 전략을 쓸 수 있다. 센서가 설치됐지만 값이 아직 없거나 잘못된 경우에는 전략을 바꾸지 않는다. 확장 실행 기능과 여러 전략을 함께 쓰는 조합은 여전히 지원하지 않는다.

## 민간시각 예약 체크포인트와 호스트 정지 — 2026-11-12

Daily 예약은 마지막으로 처리한 날짜와 그날의 중복 시각만 보관합니다. 시계를 되돌리거나 재부팅해도 이전 날짜는 이미 처리된 것으로 유지합니다. 매일 운전할 때 기록 개수 한도 때문에 멈추지 않도록 했으며, 200일 네이티브 시험으로 일정한 저장량과 재실행 차단을 확인합니다.

Daily와 DailySlots 실행기는 `schedule_checkpoint`와 `restore_schedule_checkpoint`로 같은 프로그램의 처리된 예약을 저장하고 복원할 수 있습니다. 날짜·슬롯 키·서머타임 중복 시각을 함께 보존하며, 손상되거나 다른 프로그램의 기록은 실행 상태를 일부만 바꾸지 않고 거부합니다. `observe_schedules_paused`는 호스트가 제어를 정지한 동안 지나간 예약을 기록하되 사용자 제어 로직은 실행하지 않습니다. 재부팅 후 시계 기준은 새로 잡고 제어 상태는 복원하지 않습니다. [#155](https://github.com/callin2/ghostflow-language/issues/155)의 GFB27 장치 실행 경로 누락을 보완하며 GFB 바이트 형식은 바뀌지 않습니다. 네이티브 회귀 시험은 평일 예약 중복 차단, 중복 시각별 실행, 정지·재개와 오류 시 원자적 거부를 확인합니다.

## 미출시

### 2026-12-21 — 신규 제출 원문의 실행 대상 명시 (Reference §1, 항목 151/157)

새 패키지 발급용 `compileSubmittedSource`는 지원 대상을 한 번 선언해야 하며 현재 선언은 `<!-- ghostflow:gfb30 -->`입니다. 선언 없는 제출은 형식을 추론하지 않고 거부하며, 선언한 원문 바이트는 보존합니다. 일반 컴파일과 기존 발급 패키지의 검증은 바뀌지 않습니다. `tests/submitted-source.test.mjs`에서 혼합 줄바꿈 입력, 컴파일 전 거부와 서명한 원문의 재확인을 검사합니다.

### 2026-12-17 — 고정 현지 시각 Range 이력 크기 제한 (Reference §3)

매일 반복해도 예약 처리 기록이 가득 차지 않습니다. GFES7은 마지막으로 처리한 현지 시작 날짜와 그날의 시작 시각별·반복 회차별 기록을 저장합니다. 기존 GFES2 기록은 64건이 가득 차 있어도 검증 후 읽습니다. 재시작하거나 시계를 되돌려도 앞선 날짜는 다시 실행하지 않습니다. 구형 실행기는 GFES7을 거절하며 실행 코드와 호출 규격은 그대로입니다. `tests/civil-range-runtime.test.mjs`에서 400일 동안 네이티브와 WASM 결과를 대조합니다.

### 2026-12-17 — 통합 제어 대상 (Reference §1)

`<!-- ghostflow:gfb30 -->`으로 설정·예약·제어를 한 프로그램(GFB1 버전 30)으로 묶습니다. 시뮬레이터와 PC 실행기에 같은 시각, 설정 변경과 논리 입력을 넣어 재생할 수 있습니다. 알 수 없는 대상이나 중복 지정은 컴파일할 때 거부합니다. 서명된 통합 프로그램은 실행 규칙·호출 규격·필수 기능이 맞아야 하며 컴파일러 빌드가 다르다는 이유만으로 거부하지 않습니다.

### 2026-12-14 — 순차 운영자 저장 방식 (참조 §§3, 5.2)

Rust 호스트가 순차 방식을 선택하면 이력이 32개로 가득 차도 버전 32에서 `operator-32`를 받습니다. GFCX5는 순차 ID와 변경 가능한 UTC Range 이력 대신 버전과 행별 날짜를 저장합니다. 검증한 순차 GFCX4 기록을 가져오며 기본 방식은 개별 이력을 유지합니다. `context_runtime_tests::sequential`에서 설정 1,000회, 1년간 하루 8회 시작, 시계 역행과 재시작을 검사합니다.

### 2026-12-10 - 숫자 입력 패킷이 전달한 고장 보존 ([#531](https://github.com/callin2/ghostflow-language/issues/531))

참조 WASM 호스트는 사용할 수 없는 숫자 payload만을 이유로 명시적인 입력 고장을 `Invalid`로 바꾸지 않습니다. 예를 들어 `Disconnected`와 `0.5`를 담은 `Int` 패킷은 `case`에 `Disconnected`로 전달되며, 같은 값이 `Good`이면 여전히 `Invalid`입니다(레퍼런스 §4.2). 패킷 필드 타입이 잘못되면 계속 오류로 처리합니다. 일반 및 framed WASM 회귀 시험은 고장 사유와 작성자가 지정한 응답을 검증합니다. 소스·GFB·ABI 형식은 바뀌지 않습니다.

### 2026-11-18 - 고정 시간을 사용하는 순차 운전의 예정 표시 ([#622](https://github.com/callin2/ghostflow-language/issues/622))

한 번 실행하고 대기로 돌아오는 순차 운전은 단계 시간이 고정값이거나 운전 설정일 때 이후 단계를 운행도에 표시할 수 있습니다. 정지 입력을 처리하는 Result `case`가 정상 입력값을 그대로 사용하고 오류를 `recover`와 같은 방식으로 처리하는 경우도 포함합니다. 예정 계산은 대기 상태에서 끝나며 제어 코드의 실행 동작은 바뀌지 않습니다.

### 2026-11-16 - UTF-8 표시가 있는 서명 원문 보존 ([#314](https://github.com/callin2/ghostflow-language/issues/314))

문서 및 배선 선언 파서는 파일 첫머리의 UTF-8 표시를 인식하고 원문상의 위치를 유지합니다. 패키지를 다시 검증할 때 이 표시와 줄바꿈을 포함한 서명 당시의 마크다운 바이트를 그대로 사용합니다.

### 2026-11-16 - 고정 주기의 Periodic 서명 패키지 허용 ([#622](https://github.com/callin2/ghostflow-language/issues/622))

양의 고정 Duration을 쓰는 Periodic pulse는 기존 GFB11 주기 형식을 사용합니다. 서명 패키지 검증은 운전 설정을 요구하지 않고 바이트코드의 주기와 밀리초 값이 일치하는지 확인합니다.

### 2026-11-13 - 누적 출력 한도의 운전 판정과 예정 계산 통일 ([#96](https://github.com/callin2/ghostflow-language/issues/96))

누적 출력 한도는 실제 운전과 같은 시간·저장 용량·정지 여유 기준으로 다음 시작 가능 시각과 종료 한도를 계산합니다. 출력이 꺼진 상태와 확정된 이력이 있어야 계산할 수 있습니다. 예정 계산은 운전을 예약하지 않습니다.

### 2026-11-12 - 여러 일반 Solar pulse의 프레임 실행 ([#621](https://github.com/callin2/ghostflow-language/issues/621))

날짜 필터가 없고 신뢰 시계와 건너뛰기 대체를 사용하는 Solar pulse 여러 개를 GFB16으로 실행합니다. 네이티브와 WASM은 각 사이트의 제공자 증거와 실행 판정을 독립적으로 유지합니다. 타깃 호스트가 각 디스크립터의 증거를 제공해야 합니다.

### 2026-11-12 - 일반 Solar 시계 유지와 고정시각 대체의 프레임 실행 ([#621](https://github.com/callin2/ghostflow-language/issues/621))

날짜 필터 없는 Solar pulse 하나는 시계 유지와 고정시각 대체 정책을 기존 GFB16으로 실행합니다. 서명 검증은 live config 없는 단일 pulse의 유지 시간과 현지 대체 시각을 대조합니다. 네이티브와 WASM은 대체 근거, 유지 만료, 단일 실행에 대해 동일한 추적을 기록합니다. 타깃 호스트가 해당 시계와 발생 증거를 제공해야 합니다.

### 2026-11-12 - 적용 출력 한 개의 이동 한도를 GFB29에 결속 ([#96](https://github.com/callin2/ghostflow-language/issues/96))

영속 적용 시간 계정은 `output: pump`로 Bool 출력을 지정할 수 있다. 정적 이동 한도 하나의 자원, 출력, 시간 정책을 GFB29 Program에 결속한다. 서명 패키지는 전용 출력 소유자 ABI와 정확한 정책 일치를 요구한다. 출력 소유자는 예약 마감까지 계속 ON인 경우를 검사하며, 그 사이 윈도우에서 벗어나는 완료된 ON 이력도 계산에 반영한다. 안전한 예약 시간이 정지 여유보다 짧거나 유효 이력 보관 한도에 도달하면 각각의 사유를 반환한다. 이력이 불명확하면 전체 윈도우에 걸쳐 OFF가 관찰된 뒤 복구한다. Device와 Simulator 타깃 지원에는 한도를 강제하는 출력 경로 연동이 필요하다.

### 2026-11-12 - 완료 스캔과 설정 읽기 결과 대조 ([#288](https://github.com/callin2/ghostflow-language/issues/288))

완료 스냅샷은 각 설정의 식별자, 스트림 리비전, Result 상태를 해당 스캔의 추적 기록과 대조한다. 설정 오류가 기록된 스캔에 이전 읽기 결과를 붙여 기본값을 정상으로 표시하는 요청을 거부한다.

### 2026-11-12 - 일반 Solar pulse의 framed 실행 ([#621](https://github.com/callin2/ghostflow-language/issues/621))

호환 제어에서 `trusted_only`, `fallback = skip`을 사용하는 일반 Solar pulse 하나를 기존 GFB16 context로 실행합니다. 운영 설정이 없어도 사용할 수 있습니다. 네이티브와 WASM은 같은 시각 통과, 롤백, 시계 복구와 관측 공백을 대조합니다. 여러 예약과 확장 정책은 기존 실행 경로를 사용합니다.

### 2026-11-12 - 래치 예정 시작 조건 구분 ([#622](https://github.com/callin2/ghostflow-language/issues/622))

[모니터링 계획](docs/MONITORING-PLAN.ko.md)은 일정에서 직접 시작하는 관계와
추가 조건이 있는 관계를 구분합니다. 기존 서명 계획은 조건부 표시를
유지합니다. 원문과 GFB 바이트는 같습니다.

### 2026-11-12 - UTC Daily Window와 Run 실행 ([#153](https://github.com/callin2/ghostflow-language/issues/153))

요일을 선택할 수 있는 고정 UTC Daily 예약에서 `basis = window(5min)`과 `basis = run(5min, on_time)`을 사용할 수 있습니다. Run은 `cancel_when`을 명시합니다. 두 조합을 GFB28로 컴파일하고 각 발생을 한 번만 시작합니다. Window는 현재 조건을 반영합니다. Run은 실제 시작부터 시간을 재고 취소되거나 만료되면 끝납니다. Daily Window/Run 시험은 네이티브와 WASM 스캔을 대조합니다. 호스트가 일시 정지 중에도 제어 실행 없이 예약 시각을 관측할 수 있으며, 진행 중인 Run은 일시 정지에서 끝납니다.

### 2026-11-12 - 구형 GFB10 수용 제거 ([#620](https://github.com/callin2/ghostflow-language/issues/620))

실행기와 패키지 검증기는 바이트코드 형식 10과 그 구형 `control-v9` 패키지를 거절합니다. 현행 컴파일러로 정본 `.ghost.md`를 다시 컴파일하면 됩니다. GFB11 Periodic 및 DailySlots 시험으로 현행 예약과 설정 경로를 확인합니다.

### 2026-11-12 - 원문 재검증에 같은 하드웨어 프로필 사용 ([#626](https://github.com/callin2/ghostflow-language/pull/626))

패키지 검증과 원문에 연결된 WASM 활성화는 원문을 다시 컴파일할 때 호스트가 제공한 고정 하드웨어 프로필을 전달합니다. 생성된 바이트코드와 필요한 원문·매니페스트 근거는 기존대로 대조합니다.

### 2026-11-12 - 한도를 지킬 수 없는 실행기에서 프로그램 거부 ([#96](https://github.com/callin2/ghostflow-language/issues/96))

공개 WASM 실행 경로 두 곳은 누적 한도가 선언된 프로그램을 불러오기 전에 거부합니다. 한도를 검사할 수 있는 실행기가 출력을 켜기 전에 한도를 확인해야 합니다. 전용 회계 재생 경로는 기존대로 기록한 예약을 적용합니다.

### 2026-11-11 - type을 생략한 capability 전략 선택 (#156)

strategy match에서 capability 타입을 생략할 수 있습니다. 컴파일러는 선언된
capability 타입을 확인해 타입을 명시한 match와 같은 활성화 시 질의를 만듭니다.
존재 여부는 설치 프로파일에서 확인합니다. `where`는 매치된 장비의 종류, 이름,
타입을 비교하며 기존 네이티브와 WASM의 장비 질의를 사용합니다.

### 2026-11-11 - 달력 조건에서 현지 날짜 사용 ([API #271](https://github.com/callin2/farm_studio_api/issues/271))

일반 달력 조건에 IANA 시간대를 지정할 수 있다. 네이티브·WASM 실행기는 현재 스캔의 시각과 묶인 현지 날짜를 사용한다. 달력 조건만 사용하는 GFB18 프로그램을 서명할 수 있다. 조건의 위치, 시간대, 타입이 컴파일된 프로그램과 일치해야 한다. 서울 자정 시험은 검토된 한국 공휴일 자료를 사용한다.

### 2026-11-11 - 제어식에서 현지 요일 판정 ([#155](https://github.com/callin2/ghostflow-language/issues/155))

Reference §3.8의 동작을 복구했다. `local_day_is(day\`mon..fri\`, timezone: "Asia/Seoul")`는 `Result<Bool, ClockFault>`로 컴파일된다. 호스트가 신뢰할 수 있는 시각에서 구한 현지 날짜를 전달하고 실행기가 요일 조건을 판단한다. 날짜가 없거나 모호하면 `ClockUnknown`이다. 기존 예약과 명명된 달력의 동작은 유지한다. 새 `control-v26` / GFB26는 갱신된 context 실행기가 필요하다. `tests/monitoring-plan.test.mjs`에서 평일·주말·시각 미확인의 3구역 버튼 시작을 검증한다.

### 2026-11-11 - Daily 펄스 요일 필터 ([#155](https://github.com/callin2/ghostflow-language/issues/155))

Reference §3.8의 Daily 펄스에 ``on = day`mon..fri```를 쓰면 달력 연결 없이 실행된다. 예약의 현지 날짜가 실행 요일을 결정한다. 선언한 초·밀리초와 DST 정책은 그대로 적용한다. `control-v27`과 GFB27은 기존 Daily 발생 자료를 사용한다. `tests/daily-runtime.test.mjs`와 `tests/ghostsim-daily.test.mjs`에서 검증한다.

### 2026-11-09 - 공용 원문 비교와 변경 범위 사전 검사 ([API #258](https://github.com/callin2/farm_studio_api/issues/258))

브라우저와 Node가 설정 기본값·설정 정의·제어 규칙·논리 입출력·하드웨어 선언을
같은 모듈로 구조 비교한다. `ghostdiff.mjs`는 이 모듈을 쓰는 읽기 전용 CLI다.
형식화된 범위 요청은 원문 작성 전에 허용 항목과 의존 보류 항목을 나누고,
작성된 후보가 승인한 대상을 벗어나지 않았는지 검사한다. 컴파일·import 해석·
호스트 메타데이터 확인·설치를 대신하지 않는다. 런타임 의미·GFB·ABI는 그대로다.
회귀 검증은 `source-changes`, `update-request`, `ghostdiff`, browser-toolchain의
공용 export 및 브라우저 의존성 검사에 포함한다.

### 2026-11-07 - 외부 취소 조건이 있는 유한 모니터링 계획 ([#622](https://github.com/callin2/ghostflow-language/issues/622), [Device #329](https://github.com/callin2/farm-device/issues/329))

버그 수정: 외부 정지 조건으로 감싼 경우 이미 인식할 수 있는 유한 타이머 순서도
생략되던 문제를 고쳤습니다. `phase' = if stop_pressed then Idle else case phase { ... }`는
취소 조건이 Bool 입력·복구·불변 별칭·순수 Bool 식으로만 구성되고 순서의 유일한
대기 경계로 복귀하면 `configured-timed-output`과 `sequence` 메타데이터를 유지합니다.
state·시간·설정에 의존하거나 복귀 경계를 증명하지 못한 조건은 계속 지원하지 않습니다.
대기 상태와 계속 누른 시작 입력을 반복 cycle 예측으로 바꾸지 않으며 Duration 단계는
실시간 설정 이름을 유지합니다. Reference §2.8의 상태·타이머 규칙과 GFB 바이트·실행·ABI는
바뀌지 않고 재컴파일하면 설명용 manifest 메타데이터만 추가됩니다.
동일한 bytecode와 portable replay를 포함한 회귀 근거는 `tests/monitoring-plan.test.mjs`입니다.

### 2026-11-05 - 유한 타이머 순서 예측 ([#622](https://github.com/callin2/ghostflow-language/issues/622))

모니터링 계획이 Duration 설정으로 제어하는 반복하지 않는 유한 enum 순서를
설명합니다. 예를 들어 `Idle -> First -> Second -> Rest -> Idle`은 시간이 정해진
세 단계를 `sequence`로 제공하며 기존 설정 기반 타이머 출력과 반복 `cycle`
메타데이터의 의미는 유지합니다. 지원하지 않는 전이는 순서 정보를 생략합니다.
JavaScript와 native 패키지 검증은 선언된 제한된 단계만 허용하고 `cycle`과
`sequence`가 함께 있는 패턴을 거절합니다. GFB와 실행 의미는 바뀌지 않습니다.
근거는 `tests/monitoring-plan.test.mjs`입니다.

### 2026-11-04 - 표시용 모니터링 계획 ([#622](https://github.com/callin2/ghostflow-language/issues/622))

컴파일러가 일정 due를 필수 AND 조건으로 시작하고, 고정 elapsed 타이머 시간에
종료하는 상태에 직접 연결된 Bool 출력에 선택적 `GhostFlow/monitoring-plan-v1`
메타데이터를 생성합니다. 증명된 연결을 최대 32개 설명하며 지원하지 않는 식의
연결 정보는 생략합니다. GFB와 실행 의미는 바뀌지 않습니다. JavaScript 패키지
검증은 정규 원문을 다시 컴파일해 계획을 대조하고, native 패키지 검증은 크기 제한과
선언된 출력·타이머·상태·일정 참조를 확인합니다. 실제 이력과 조건부 예고는 Device가
담당합니다. 계산된 일정은 출력이 실제 적용됐다는 증거가 아닙니다.
JavaScript 런타임 consumer도 legacy와 framed manifest 검증에서 이 모니터링 메타데이터를 허용합니다.

### 2026-11-02 - 바인딩된 Bool 호스트의 품질 입력 ([#618](https://github.com/callin2/ghostflow-language/issues/618))

`BoundResourceControlRuntime.step({ nowMs, inputs, samples })`은 유한 공유 자원
프로필의 명시적인 Bool 품질 관측을 받습니다. `ControlRuntime`과 같은 WASM
conditioner와 선언된 품질 rail을 사용합니다. 누락되거나 오류인 mode 관측은
미확정으로 유지합니다. native scan이 거절되면 conditioner 상태를 되돌리고
동일한 scan ID로 수정한 관측을 다시 시도할 수 있습니다. 잘못된 packet은
dispatch 전에 거절합니다. 한 instance에서 호스트 `step`과 native `scan`을
섞어 호출할 수 없습니다. 기존 raw frame 실행은 유지하며 실제 I/O는 수행하지
않습니다. 기존 품질 입력 소스 계약의 브라우저 호스트 연결을 보완한 것으로,
제어 정책의 의미는 바뀌지 않습니다.

### 2026-10-29 - 호환 바인딩 교체 시 설정 유지 ([#295](https://github.com/callin2/ghostflow-language/issues/295), [#590](https://github.com/callin2/ghostflow-language/issues/590))

InstalledControlHost가 호환 센서 바인딩 교체를 승인할 때 보유한 설정 checkpoint를
복원합니다. 새 run에서도 일반 설정의 Result 값, fault, revision, history를 유지합니다.
Run overlay는 새 run의 첫 판단 전에 반환하고 Until overlay는 기존 만료 시각을
유지합니다. 제어 상태, 타이머, 센서 관측은 새로 시작합니다. 교체 실패 시 기존 소유자를
보존하고 합성 scan과 checkpoint 캡처의 경합을 차단합니다.
근거는 `tests/reference-change-lifecycle.test.mjs`입니다.

### 2026-10-29 - 설치된 합성 실행 ([#290](https://github.com/callin2/ghostflow-language/issues/290), [#302](https://github.com/callin2/ghostflow-language/issues/302))

InstalledControlHost가 직접 port를 연결하는 한정 `control-v10` 합성 프로필을 승인하고
설정 런타임을 소유합니다. 같은 scan의 출력 설명에 실제 유효 설정과 승인한 instance
endpoint를 연결합니다. instance 센서 계약은 root 수집 endpoint에 대해 검사합니다.
거절된 교체는 소유자 전체를 보존하고 수락된 교체는 새 run으로 시작합니다.
config/timer 표현식 설명은 여전히 unavailable이며 물리 적합성은 unknown입니다.
REF-06-002의 지정된 독립성 사례는 native/WASM과 설치 호스트에서 검증합니다.
REF-06-016은 두 인스턴스 각각의 설명을 원본 노드·위치·리비전·설정·서로 다른 endpoint와
대조합니다. 더 넓은 6.7절의 requested부터 safe까지 이어지는 전체 제약 설명 경로는 미완료입니다.
런타임 dispatch 실패 시 과거 완료 결과를 보존하면서 현재 설명의 유효성을 해제합니다.
사전 검사 거절은 현재 proof를 유지합니다.
`docs/INSTALLED-SENSOR-BINDING.md`와 `tests/installed-composition.test.mjs`에 근거가 있습니다.

### 2026-10-29 - 정확한 Interaction provenance 복원 ([#287](https://github.com/callin2/ghostflow-language/issues/287), [#590](https://github.com/callin2/ghostflow-language/issues/590))

Interaction Schema 복원은 스키마를 검증하기 전에 저장된 소스 노드와 의도
메타데이터를 정식 소스의 재컴파일 결과와 비교합니다. 이전에는 원본 소스와
GFB 바이트가 같아도 호출자가 메타데이터, 스키마, 알람 descriptor를 함께 바꾸면
`GF-ABSENT-FROM-SOURCE`처럼 존재하지 않는 앵커를 수락할 수 있었습니다.
유효한 스키마 버전과 소스 식별자는 보존합니다. 독립·합성·알람 거절 회귀는
`tests/interaction-emission.test.mjs`, `tests/composed-interaction.test.mjs`,
`tests/alarm-observation.test.mjs`에서 검증합니다. 설정 복원 테스트는
`tests/settings-default-provenance.test.mjs`에서 0.3과 0.4 계약을 유지합니다.
정식 재현은 검증 후 저장한 compact-profile 소스도 외부 프로파일 closure를
다시 요구하지 않고 복원합니다. 예를 들어 `profile: example-board@1` 프로그램은
정확한 소스 digest, 노드 위치와 0.3 또는 0.4 스키마를 유지합니다. 일반 컴파일은
계속 프로파일 digest와 binding을 검증합니다. 재현은 프로그램 출처를 재구성하며
설치 구성을 검증하지는 않습니다.

### 2026-10-29 - 스캔이 소유하는 알람 생명주기 ([#287](https://github.com/callin2/ghostflow-language/issues/287))

소스가 검증된 외부 descriptor로 scalar scan profile의 작성된 Bool 상태를
알람에 연결할 수 있습니다. Rust가 내보내기 전에 발생/해제 episode와 현재
조건을 기록하므로 false→true→false 뒤에 조회해도 두 전이를 받습니다.
알람 v1은 명시적 gap을 가진 유한 보존과 binding/run/stream cursor를 추가합니다.
실패한 스캔과 조회는 순서를 진행하지 않습니다. 원본 GFB 바이트와 v0 snapshot은
그대로입니다. 통합 command stream은 별도 설계로 남습니다. 전체 레코드
native/WASM 일치와 거절 검증은 `tests/alarm-observation.test.mjs`에 있으며
범위와 schema는 [알람 v1 계약](contracts/alarm-v1/README.ko.md)에 있습니다.

### 2026-10-29 - 소스에 결합한 연속 Percent 중재 ([#249](https://github.com/callin2/ghostflow-language/issues/249), [#590](https://github.com/callin2/ghostflow-language/issues/590))

Reference §4.9는 control 내부 `resource_policy`에 이름 있는 Percent 요청과 상한을
정의합니다. `select = max`는 70%와 40% 중 70%를 선택하고 정상 20% 상한은 최종
20%를 만듭니다. Rust가 스캔 커밋 전에 결정 전체를 소유합니다. fault는 이유를
유지하며 작성한 `safe`를 사용하고 정상 상한의 제한도 받습니다. 별도 작성자와
objective/PID 결합은 거부합니다. GFB25와 typed GFRB2/GFRS2 binding packet을
추가하며 GFB17 Bool bytes와 pointer/length export는 그대로입니다. 이전 런타임은
새 profile을 거부합니다. native/WASM 결정 전체 일치, 동률, fault fallback,
binding 거부와 실패 스캔 원자성은 `tests/continuous-resource-control.test.mjs`에서
검증합니다.

### 2026-10-29 - 합성 런타임 관측 ([#290](https://github.com/callin2/ghostflow-language/issues/290), [#302](https://github.com/callin2/ghostflow-language/issues/302))

명시적 Interaction 생성이 스키마 0.5와 스냅샷 0.3으로 가져온 상태·타이머·설정을 지원합니다.
예를 들어 `east`와 `west`는 각각의 `setting.duration`, 원본 위치와 인스턴스별 의도 앵커를 유지합니다.
TemporarySettingsHost는 추가 tick 없이 자신이 수락한 스캔과 실제 적용 설정을 게시합니다.
실행 후 관측에 실패해도 제어 스텝은 수락된 상태로 유지합니다. 독립 프로그램의 계약 형식과
제어 평가 의미는 바뀌지 않습니다. 정식 원본 재현, 실제 framed·legacy 호스트 관측, 중첩
인스턴스와 버전이 명시된 corpus를 `tests/composed-interaction.test.mjs`에서 검증합니다.
설치·binding 소유권과 합성 출력 설명은 별도 후속 작업입니다.

### 2026-10-29 - 스캔 소유 출력 단계 집계 ([#211](https://github.com/callin2/ghostflow-language/issues/211))

명시적으로 연결한 BoolActuator 자원의 durable `on_time` 관찰 account가 requested,
safe, confirmed 단계를 허용합니다. Rust 스캔 소유자가 requested와 safe 구간 및
관측 범위를 기록합니다. 20초 요청이 차단되면 requested 20초, safe 0초이며 피드백이
없는 confirmed는 Unknown입니다. 이전에는 이 선언을 실행 컴파일에서 거부했습니다.
영속 스냅샷은 소스·출력·단계·run에 결합하며 새 run은 재시작 전 구간을 연장하지
않습니다. 관측 공백, 영속 저장 대기와 용량 소진은 Unknown입니다. 이 관찰 프로필은
admission limit와 event account 혼합을 거부합니다. 기존 applied receipt 집계는
유지합니다. native와 WASM 회귀 검증은 `tests/stage-accounting-control.test.mjs`에
있으며 Reference §3.4와 §4.7의 물리 증거 구분을 유지합니다.

### 2026-10-29 - 가져온 모듈의 의도 provenance ([#290](https://github.com/callin2/ghostflow-language/issues/290), [#302](https://github.com/callin2/ghostflow-language/issues/302))

고정된 import의 의도를 작성된 인스턴스별 범위에 보존합니다. 정의나 인스턴스가 다르면 같은 anchor ID도 합치지 않습니다.
원본 위치, 정의 revision·digest, node ID, 정확한 source closure digest를 유지하며, 가져온 가정의 확인 상태와 작성 주체를 바꾸지 않습니다.
정규 원본 재컴파일과 패키지 검증은 위조된 provenance를 거절합니다. 독립 문서 artifact는 바뀌지 않습니다.
일반 컴파일과 실행은 가능하며, Interaction v0가 표현할 수 없는 imported intent를 투영해 달라는 요청은 명시적으로 거절합니다.
실제 설치 snapshot·binding 및 공개 descriptor 연결은 후속 범위입니다.

### 2026-10-29 - 설치 전략 프로필의 원자 적용 ([#243](https://github.com/callin2/ghostflow-language/issues/243))

InstalledControlHost가 검증된 센서 바인딩과 Bool 출력의 capability로 소스 검증된 전략을 활성화합니다.
Stale 샘플은 선택된 전략의 Result로 처리합니다. 호환되지 않는 후보 프로필은 현재 프로필·run·입력 품질 상태·Program 상태를 유지한 채 거부합니다.
호환 후보는 완료된 step 사이에서 새 run으로 게시합니다. 선택 센서의 absence와 물리 Driver 설치는 이 한정된 호스트 계약 밖에 남습니다.

### 2026-10-29 — 활성 Station 세션 ON 시간 ([#208](https://github.com/callin2/ghostflow-language/issues/208))

유한한 Station adapter가 기존의 적용된 펌프 ON 누적값을 Rust의
`session_actual_on_ms`와 WASM의 `sessionActualOnMs`로 공개합니다.
이전에는 finish에서 정산한 일일 합계만 공개했습니다. 활성 세션의 ID가
일치하면 시간을 진행하지 않고 OFF 구간에도 누적값을 유지해 읽습니다.
10s ON, 10s OFF, 20s ON trace는 시각 40,000ms에서 30,000ms를 읽으며,
일일 정산은 durable finish에서 유지합니다. 없거나 ID가 다르거나 종료·복원된
세션은 거절합니다. ABI는 상태 반환과 정확한 u64 출력을 제공하는 getter를
추가하며 새 wrapper는 해당 export를 요구합니다. Native와 WASM 검사는
이 경계와 BigInt 정밀도를 확인합니다. Reference §3.4의 일반 작업과 다른 시간
의미는 별도 계약으로 남습니다. 언어 문법, artifact 형식, Device firmware는
변경하지 않습니다.

### 2026-10-28 — 자연 사건의 요일 조건 실행 ([#224](https://github.com/callin2/ghostflow-language/issues/224))

Solar와 Tide의 `on = day` 요일 조건은 offset 또는 선택된 fallback을 적용한
예정 현지 날짜로 판정하고, provider의 원래 사건 날짜도 보존한다. 요일이 맞지 않으면
`DayIneligible`로 종료하며 missed pulse를 만들지 않는다. 날짜 근거의 누락·충돌은
scan 전체를 거부하고, IANA 변환 불가는 Unknown으로 남아 뒤늦은 pulse를 만들지 않는다.
필터가 있는 자연 일정은 별도 GFB24/control-v24 profile을 사용하며 이전 실행기는 거부한다.
native/WASM 시험은 자정 통과, 재시작, 날짜 근거 거부와 변환 불가를 확인한다.
이는 compiler/runtime 검증이며 Device 또는 실제 장치 검증을 포함하지 않는다.

### 2026-10-28 — one-shot At Window 실행 ([#153](https://github.com/callin2/ghostflow-language/issues/153), [#215](https://github.com/callin2/ghostflow-language/issues/215), [#219](https://github.com/callin2/ghostflow-language/issues/219))

Reference §3.5의 `At`에서 양의 상수 `window(Duration)`을 `.due`, `.open`,
`.missed`와 함께 실행한다. 이전 Window는 설계 단계였다. 08:00의
`window(5min)`은 08:05 전 첫 eligible accepted scan에서 한 번 admit한다.
`.open`은 관측 gap으로 admission이 terminal missed가 되어도 현재 trusted 구간과
predicate level을 나타낸다. `.due`는 같은 occurrence에 다시 발생하지 않는다.
거부된 scan은 clock과 terminal ledger를 되돌리고, 복원한 checkpoint는 재부팅을
가로질러 중복을 막는다. GFB23/control-v23은 Pulse와 구별되는 profile이며 이전
runtime에서는 거부된다. native/WASM Reference trace는 늦은 predicate, 관측 gap,
반열림 종료 경계와 재시작을 검증한다. Device 또는 실제 장치 검증은 포함하지 않는다.

### 2026-10-28 — context profile의 연속 타이머 ([#47](https://github.com/callin2/ghostflow-language/issues/47))

Reference §3.3의 버그 수정이다. config와
`timer on_age = continuous_true(running);`을 함께 선언한 control도 이제
`ControlRuntime`으로 활성화한다. 이전에는 compiler가 지원하는 타이머 descriptor를
만들었지만 context manifest 검증기가 `mode` 필드를 거부했다. context와 scalar
profile이 기존 타이머 descriptor 검증을 공유하도록 수정했다. elapsed 타이머는
계속 state를 요구하며 알 수 없는 mode와 혼합 descriptor 형식은 거부한다.
native/WASM 회귀는 10초 ON, 10초 OFF, 20초 ON trace의 상태 age와 연속 시간을
비교한다. GFB encoding, 타이머 의미와 Device 펌웨어는 변하지 않는다.

### 2026-10-27 — 동적 Percent 산술 범위 검사 ([#591](https://github.com/callin2/ghostflow-language/issues/591))

Reference §2.1의 버그 수정이다. 동적 Percent 결과도 선언한 `0..100` 범위를
유지한다. 이전에는 `state p: Percent = 90%;` 다음에
`output x: Percent; x <- p + 20%;`를 작성하면 오류 없이 `110`을 출력했다.
이제 실제 평가한 덧셈은 상태나 출력을 commit하기 전에 `percent-out-of-range`로
tick을 거부한다. 동적 오류 처리 방식을 명시한 변경이다. 소수 값, 지연 분기,
Number를 반환하는 Percent 비율의 의미는 유지한다. 중간 표현식과 펼친 함수 본문도
같은 검사를 받는다.

guard가 있는 실행물은 opcode `60`과 `percent-range-v1` runtime 요구를 추가한다.
기존 GFB 배치는 유지한다. 이전 core는 활성화 전에 알 수 없는 명령으로 거부하므로,
이 실행물을 사용하려면 갱신된 portable core가 필요하다. native/WASM 회귀는 범위,
실패한 tick의 재시도, 분기 선택과 잘못된 bytecode를 검사한다. Device 펌웨어는
이 작업에서 갱신하지 않는다.

### 2026-10-24 — 간결한 profile의 명시적 provider ([#584](https://github.com/callin2/ghostflow-language/issues/584))

간결한 `bindings`는 이제 단위 없는 Bool/Number 품질 센서 또는 기존 scalar 입력에
`software:<같은 논리 이름>`, 단위 없는 Number 센서/scalar 입력에
`host:scan-delta-ms`, Bool 출력에 `observation:<같은 논리 이름>`을 받는다. 이전에는
이 선택자를 잘못된 물리 채널 형식으로 거부했다. 물리 바인딩 기록과 실행 본문 바이트는
변하지 않는다. 누락·타입·이름·중복·물리 채널에서 scalar 입력으로의 잘못된 연결은
원본 위치를 포함해 거부한다. 이는 정적 profile 계약이다. Device Number 값 공급과
package 연결, 실제 장치 검증은 별도다. 예를 들어 같은 compact map의
`modeA: software:modeA`, `dtMs: host:scan-delta-ms`,
`faultA: observation:faultA`를 해석한다. 공개 Node/browser 두 밸브 및 잘못된
바인딩 회귀 검사가 이 규칙을 확인한다.

### 2026-10-22 — 섭씨 측정값의 타입 안내 ([#537](https://github.com/callin2/ghostflow-language/issues/537))

미선언 `Celsius` 측정 타입의 컴파일 진단에서 `Temperature`와 `30°C` 같은
단위 있는 값을 쓰도록 안내한다(Reference §2.9). 이전 오류는 알 수 없는 타입
이름만 표시했다. Node/browser 진단과 사람용·JSON·TOON CLI 출력에서 기존
물리량별 타입 조회표로 연결한다. 오류 코드·원래 위치·실패 종료는 유지하고,
별칭이나 자동 변환은 추가하지 않는다. 사용자 정의 `Celsius` enum과 유효한
프로그램의 실행 바이트도 보존한다. 수정법·CLI 전달·기존 산출물 보존을 회귀로
검증한다.

### 2026-10-22 — 공개 WASM host에서 지역 제약 묶음 실행 ([#558](https://github.com/callin2/ghostflow-language/issues/558))

Reference §4.8의 문서화된 동작을 복구한 버그 수정이다. scalar/sensor
`ControlRuntime` host가 컴파일러의 `localConstraints` 출처 metadata를 받는다.
이전에는 유효한 `constraints Safety { require at safe_output pump => valve; }`가
컴파일된 뒤 host admission에서 알 수 없는 키 오류로 거절됐다. 묶음·규칙·출처의
상한과 Bool 출력 참조를 검증하며 미지원 metadata의 엄격한 거절을 유지한다.
요청·안전 출력과 위반 trace는 기존 GFB 규칙으로 계산한다. 언어 profile·bytecode
형식·WASM ABI는 바꾸지 않는다. 공개 legacy/framed host 회귀는 implication,
require-any, mutex, 복구와 잘못된 metadata를 검사한다. 가상 실행 근거이며
물리 출력 검증은 아니다.

### 2026-10-20 — 타입이 있는 출력 관측 ([#578](https://github.com/callin2/ghostflow-language/issues/578))

Reference §4.7에 선언한 Bool 출력용 `output_status`, `output_health`,
`output_completion`, `output_fault`를 추가했다. 이전에는 source가 renderer
생명주기 근거를 읽을 수 없었다. 예를 들어 `output_fault(pump) == OutputTimeout`으로
source state를 유지하고 기존 상태 전이로 수동·자동 복구를 선택한다. pending은
오류를 추가하지 않고 health는 요청 status와 독립적이며 완료는 host write·장치 ACK·
readback을 구분한다. 신뢰 관측은 run·출력·요청 identity에 결합하며 오래된 receipt와
전용 rail 덮어쓰기는 거부한다. scalar/sensor profile은 기존 scalar GFB encoding과
control-v22를 사용하고 호환되지 않는 context profile·미지원 host는 거부한다.
기존 manifest는 유지한다. compiler·tracker·host·서명 package 회귀가 pending·완료·
오류·독립 출력·reset·변조를 검증한다.

### 2026-10-20 — 종료 출력 관측에 요청 identity 요구 ([#578](https://github.com/callin2/ghostflow-language/issues/578))

버그 수정: portable tracker와 reference host에서 `OutputFailed` 및
`OutputUnknown`은 실제 dispatch된 요청의 0이 아닌 ID가 있어야 한다. 이전에는
요청이 없는 `requestId = 0, status = OutputUnknown`도 종료 생명주기 결과로
받아들였다. 시작 상태는 faulted health와 함께 `requestId = 0,
status = OutputInitial`을 계속 사용할 수 있다. 종료 관측의 0이 아닌 부분 완료
근거는 보존한다. 요청 없이 종료 상태를 보내던 provider는 시작 상태를 보고하거나
결과를 해당 요청에 결합해야 한다. Rust와 JavaScript 회귀가 두 종료 상태, faulted
시작 상태와 부분 완료를 검사한다.

### 2026-10-20 — runtime 활성화 없는 검증 ([#572](https://github.com/callin2/ghostflow-language/issues/572))

framed validation-only 진입점은 runtime을 활성화하지 않고 bytecode와 capability
선택을 검사한다. 유효한 GFB21·GFB22 context package를 provider binding 또는
restart 초기화 전에 검증할 수 있다. 이전에는 activation을 호출하여 미연결
schedule을 거부하고 선택한 runtime 상태를 변경했다. 누락·타입 불일치·모호한
capability는 계속 거부하며 실제 실행 activation의 binding·lifecycle guard도 유지한다.

### 2026-10-20 — 기존 Bool 입력의 명시적 검증 ([#572](https://github.com/callin2/ghostflow-language/issues/572))

독립적인 기존 필수 Bool control은 raw use site를 보존하고 잘못된 frame을 실행
전에 거부하는 새 source revision을 검토할 수 있다. source-bound metadata와
마지막에 추가한 전용 state가 현재 raw lowering을 결합한다. 두 reference host
경로와 서명 package가 계약을 강제하고 지원하지 않는 physical target은 거부한다.
일반 input은 Result다. fault 기본값, 이전 compiler fallback, 새 GFB format,
WASM ABI 또는 physical runtime 변경은 없다.

### 2026-10-19 — 생략한 civil Range 반복 시각 fact ([#541](https://github.com/callin2/ghostflow-language/issues/541))

불변 IANA Range는 `dst_missing = next_valid`와 함께 사용한
`dst_repeated = skip`에서도 host의 null·fold-zero marker를 수용한다. 이전에는
유효한 이 조합이 scan을 거부했다. null marker는 여전히 선언된 skip 정책과 fold 0을
요구하며 구간을 만들거나 선택된 fold를 대신할 수 없다. Native/WASM/ghostsim
회귀가 두 skip 정책과 잘못된 marker를 검사한다. GFB21 Range와 GFB22 lifecycle
할당은 유지한다.

### 2026-10-17 — 간결한 profile front matter ([#555](https://github.com/callin2/ghostflow-language/issues/555))

Public compile API는 `profile`, 선택적 `devices`, 평평한 `bindings`와 호출자가
제공하는 `hardwareProfiles` closure를 지원한다. 보드·드라이버 기본값을 재사용하여
고객이 하드웨어 정보를 반복 작성하지 않게 한다. 고정 profile 상속, 타입이 있는
일반 매개변수 재정의, 명시적 기본 연결, transport/protocol/settings, 공유 자원의
주소 충돌과 채널 타입을 정본 위치에서 검사한다. Profile이 없으면 하드웨어를
추정하지 않고 오류를 낸다. Node/browser API 검사는 원본과 실행 바이트를 보존한다.
[목적부터 기술한 설계](docs/PROFILE-FRONT-MATTER.md)는 이 Language 단계와 실제
profile 배포, CLI/package 연결, MCU 버스 공유의 남은 작업을 구분한다.
Runtime ABI를 변경하거나 새로운 실기기 검증 완료를 주장하지 않는다.

### 2026-10-16 — 재사용 가능한 hardware front matter ([#555](https://github.com/callin2/ghostflow-language/issues/555))

Reference 1.1은 정본 문서의 YAML `hardware`를 예약한다. 이전에는 무시하던
하드웨어 선언을 정확한 소스에 묶인 plan으로 제공하며 고정 profile/module,
일반 bus/instance 설정과 입력·출력 바인딩을 담는다. 예를 들어
`current: { instance: power, channel: current }`는 Number 타입과 독립적으로
드라이버를 선택하고 출력 렌더러도 같은 역할 모델을 사용한다. 잘못되거나
모호한 YAML과 참조는 정본 위치에서 실패한다. 일반 front matter와
GFB/runtime/package 형식은 유지한다. Provider schema와 배포 admission은 Device
책임이며 hardware import 조합은 명시적으로 미지원이다.
`tests/hardware-frontmatter.test.mjs`가 정체성, 중첩 설정, 역할, 오류 선언과 컴파일
바이트 일치를 검증한다.

### 2026-10-16 — 기본 intent-link 경고와 실행 가능한 안내 ([#553](https://github.com/callin2/ghostflow-language/issues/553))

버그 수정: compiler, CLI 및 package 생성이 원본 위치와 실행 가능한 안내를 포함한
intent-link 범위 경고를 보고합니다. `GF_INTENT_LINK_MISSING`은 link되지 않은 top-level
connection/next/require/mutex/let/function/signal/schedule/timer 문장을 다룹니다.
`GF_INTENT_LINK_COVERAGE_UNSUPPORTED`는 지원 link target이 없는 top-level
adapt/objective/account/constraint/adapt-setting/degraded 소유자와 nested
connection/connect/next/require/mutex 문장을 식별하며, 안내문은 예시가 즉시 적용할
수정이 아님을 밝힙니다. 선언은 뒤의 동작을 포함하지 않으며 경고는 전이 의미를
추론하거나 intent를 확인하지 않습니다. 미확인 assumption은 계속 미확인입니다. 경고는
최대 20개이며 초과 시 잘림 metadata를 표시합니다. 인스턴스화한 import 정의도 원본
문장에서 보고합니다. 기존 오류 동작, 실행 결과, GFB 바이트 및 runtime 동작은
유지됩니다. 회귀 검사는 `tests/intent-link-diagnostics.test.mjs`와 CLI/package 회귀
검사에 포함됩니다.

### 2026-10-14 — 서명된 immutable IANA Range 허용 ([#541](https://github.com/callin2/ghostflow-language/issues/541))

Portable 서명은 실행 가능한 GFB21 profile을 거부했지만 이제 immutable IANA
Range21/control-v21/context-scan-abi-v5와 이 내부 profile을 담은 lifecycle22를
허용한다. 예를 들어 Asia/Seoul22:00/7h Range와 `restart_event`를 한 signed package에
유지한다. 기존 profile과 GFB11 scalar config/Periodic 제한은 유지한다. 전체 JS owner
replay 및 Rust descriptor·predicate byte 비교는 다시 서명한 manifest·header 대체를
거부하며 predicate 실행은 바꾸지 않는다. `tests/civil-range-package.test.mjs`와 native
signed fixture 검사는 branch, integer, conversion과 Result predicate를 포함한다.
Package 허용 변경이며 VM 의미·역사적 hash·release·물리 검증 주장을 바꾸지 않는다.

### 2026-10-14 — lifecycle과 immutable IANA Range framing 통합 ([#536](https://github.com/callin2/ghostflow-language/pull/536), [#541](https://github.com/callin2/ghostflow-language/issues/541))

두 source 기능을 유지한다. immutable IANA Range는 GFB21을 유지하며 restart
lifecycle은 변경 없는 내부 byte를 GFB22로 감싼다. 예를 들어 `restart_event`와
Asia/Seoul immutable Range를 함께 쓰는 프로그램은 두 계약을 유지한다.
역사적 lifecycle19 release와 미발행 lifecycle21 후보는 탐지 변환 없이 거부한다.
검토한 source를 통합 owner 후보로 재컴파일하고 consumer pin을 조정해야 한다.
기존 Range19/20 및 reserved restart input 의미는 유지한다. native/WASM 회귀
검사는 유효한 결합 실행과 잘못되거나 충돌하는 framing 거부를 확인한다.
이 source 통합은 artifact 발행, 서비스 배포 또는 물리 출력 검증을 뜻하지 않는다.
Reference 5.2, Bytecode와 Scan frame WASM을 참고한다.

### 2026-10-12 — typed lesson 시나리오 관측 ([#541](https://github.com/callin2/ghostflow-language/issues/541))

Lesson bundle v1 프레임은 기존 runtime 형식 `{ epoch, id, timestampMs, quality, value }`의
선택적 `samples`를 받습니다. 이전 시나리오는 일반 `inputs`만 운반할 수 있어 정본 취득
Result의 sample identity와 fault를 표현할 수 없었습니다. `compileLessonBundle`은 이제
프레임 바인딩을 컴파일한 manifest와 대조하고 `inputs`에 들어간 sensor 이름을 거부합니다.
sample 생략은 그대로 유지하며 identity, quality, 정상 값을 합성하지 않습니다. fault 응답은
계속 작성된 소스가 소유합니다. 이행하는 lesson에는 새 source revision, 명시적 관측과 이를
지원하는 language pin이 필요합니다. compiler, GFB, core, WASM은 바꾸지 않습니다.
`docs/LESSON-BUNDLE.ko.md`를 참고하세요. `tests/lesson-samples.test.mjs`는 schema/무결성
경계와 실제 WASM fault 복구 및 새 세션 재생을 검증합니다.

### 2026-10-11 — 불변 IANA DailySlots Range ([#541](https://github.com/callin2/ghostflow-language/issues/541))

Reference 3.5는 불변 비 UTC `DailySlots<15min>`과 고정 경과 시간 Range를 허용한다.
이전에는 이 조합의 실행을 거부했다. 예를 들어
`timezone = "Asia/Seoul"; selected = [22:00]; basis = range(7h);`는 다음 날
05:00까지 실행하며 별도 `[05:00]` / `range(17h)`는 낮 구간을 정의한다.
GFB21 / `civil-range` tag 19 / control-v21로 제한된 프로필을 구분한다.
기존 UTC 프로필과 civil occurrence row field는 유지하고 이전 loader는 새 프로필을
거부한다. 비 UTC Daily/config Range나 일반적인 DST local 종료 시각 연산은 추가하지 않는다.

Host는 rolling coverage와 전날 occurrence를 공급한다. Rust는 선언 slot, fold/gap,
identity와 revision 일관성, coverage 및 실제 구간 비중첩을 검사한 뒤 기존
RangeEngine으로 실행한다. 첫 evidence에서 아예 누락한 IANA occurrence의 완전성은
host tzdb 책임이다. 늦은 admission은 반열린 구간의 남은 시간만 사용한다. admit한
deadline은 wall 보정과 trust 상실에도 유지되며 소비 identity를 복원해도 admit한
timer는 재개하지 않는다. 집중 적합성 검사: `tests/civil-range-runtime.test.mjs`.
canonical `tests/fixtures/issue541-seoul-traffic.ghost.md` fixture는 낮 red 60초,
green 20초, yellow 3초와 밤 yellow의 전체 1초 주기(500ms ON / 500ms OFF)를
사용하며 밤 red/green은 OFF다. 이는 compiled 시뮬레이션 근거이며 공공도로 또는
실물 장치 검증은 아니다.

### 2026-10-06 — 실행 가능한 의도 출처 진단 ([#537](https://github.com/callin2/ghostflow-language/issues/537))

Reference 1.2 의도 링크 계약의 버그 수정입니다. 스키마 요청에서 링크 없는
`state hot: Bool = false;`는 짧은 메시지만 반환했지만, 이제 원본 선언 위치와
Markdown anchor 및 인접 코드 link를 설명하고 소스/문서/리비전 ID를 보존합니다.
수정 힌트는 작성자 검토를 위한 명시적인 미확인 AI 가정(`relation=assumes`)이며,
확인된 의도를 만들어 내거나 소스를 자동 수정하지 않습니다. Node와 브라우저
회귀 검사에서 state/timer/operator config 수정이 실행 바이트 변경 없이 컴파일됩니다.
기존 출처 거부 및 스키마 식별 검사, 문법, GFB/ABI, 런타임, 릴리스 정책은 유지됩니다.
### 2026-10-06 — Boolean 요청 출력 설명 ([#283](https://github.com/callin2/ghostflow-language/issues/283))

Reference 5.3의 제한된 실제 평가 경로 관찰을 추가한다. 선택적 Rust VM
instruction witness와 artifact에 결속된 compiler sidecar가 한 완료 scan의
지원되는 요청 Bool 표현식을 설명한다. false gate와 0 divisor를 사용한
`pump <- gate && (1.0 / divisor > 0.0)`에서 첫 항의 false가 OFF의 근거이며
생략된 둘째 항에는 실제 값이나 support가 없다. 공유 DAG의 support는
parent/output occurrence별로 구분한다. 기존 GFB bytes와 실행 의미는 유지한다.
실패 scan은 새 완료 proof를 만들지 못하며 source/module/run/scan/time join은
stale을 구별한다. `tests/explanation-path.test.mjs`가 실제 native/WASM parity와
거부 경계를 검증한다. timer/schedule/composition/safety/Result/transition proof는
명시적 미지원이며 issue88 전체 완료나 하드웨어 검증을 주장하지 않는다.

### 2026-10-05 — reserved lifecycle input 통합 ([#531](https://github.com/callin2/ghostflow-language/issues/531))

정확한 `restart_reason: RestartReason`과 `restart_event: Bool` 선언은 runtime 소유
scalar port로 유지하고 일반 외부 `input`은 typed Result 취득을 사용한다
(Reference 1/2/5). 이 reserved port에는 optional 표기와 conditioning block을
허용하지 않는다. 원인은 고정되고 이벤트는 commit된 scan 뒤에만 지워진다.
새 소스 문법이나 자동 fault 정책은 추가하지 않는다. 버그 수정: 로컬 후보는
모든 GFB19를 lifecycle envelope로 해석하는 대신 임시 GFB21 framing을 사용한다.
GFB19 live Range start와 GFB20 TimeSlots Range byte 의미는 유지한다.
공개된 lifecycle prerelease `ghostflow-runtime-99ca1a3`는 보존하며, 충돌하는
GFB19 wrapper는 이 통합 loader에서 거부한다. 채택 전에는 명시적인 source
재컴파일, owner 번호 할당과 consumer 조정이 필요하다. Package base 허용 범위는
좁게 유지한다. 예: `restart_event`는 Bool을 직접 읽고 `input start: Bool;`은
`start |> recover(false)`가 필요하다. 회귀 검사는 reserved 선언,
native/WASM wrapper 거부와 Range 동등성을 검증한다.
모든 framed 활성화 경로는 이제 restart 초기화를 ScanDriver로 전달한다.
이전 context, schedule, temporal 활성화는 초기화를 누락했다.
lifecycle/live-Range 결합 회귀 검사는 commit 후 이벤트 소비를 확인한다.

### 2026-10-05 — 품질 기반 canonical input ([#531](https://github.com/callin2/ghostflow-language/issues/531))

외부 `input` 선언은 기존 sensor의 Result, conditioning과 optional capability
규칙을 계승한다(Reference 1/4). `input request: Bool;`은
`request |> recover(true)`처럼 명시적으로 처리한다. healthy false는 false다.
기존 `sensor` 선언은 새 revision migration 진단으로 거부한다. 저장 소스/이력은
보존하고 이전 plain input의 fault 정책을 검토한다. Bool/Number/quantity wire
정보, GFB 형식과 WASM ABI는 그대로다. Int와 기존 Duration/Date/TimeOfDay/DateTime scalar 범위에도
반올림 없이 같은 타입별 품질 계약을 적용한다. 잘못된 숫자 관측값은 Invalid가
되고 정확한 payload는 identity filter를 유지한다. canonical input 회귀 검사는
plain/framed WASM의 품질, conditioning과 bytecode 일치를 다룬다. optional Int
capability는 기존 Int tag를 유지해 설치된 입력이 품질과 무관하게 present
전략을 선택한다. Host는 Bool의 숫자 범위를 거부하며 source replay는 서명된
전체 quality descriptor가 canonical input conditioning과 일치하는지 검사한다.
별도로 서명한 metadata 대체로 이 계약을 바꿀 수 없다. native package는
취득 metadata의 타입별 범위와 생성된 sample identity를 별도로 검사한다.
canonical source를 다시 컴파일하는 검사는 아니다.

At 전용 예약 프로필도 typed quality input을 허용한다. 기존 sensor 분류 금지는
이미 지원하던 외부 예약 조건의 canonical 대체 입력까지 거부했으므로 제거했다.
명시적인 `allow |> recover(false)`는 사용할 수 없는 조건의 실행을 차단한다.
At clock/recovery 규칙, GFB14와 context ABI는 유지한다. At 계약, native/WASM
실행 parity 및 fault 회귀 검증으로 이 수정을 확인한다.
Bool의 `valid` 범위는 host/native admission과 동일하게 컴파일 단계에서 거부한다.
이전에는 boolean 범위가 어느 host에서도 실행할 수 없는 manifest를 만들 수 있었다.

현재 curriculum, tutorial, book과 test fixture는 새 source revision에서
Result를 명시적으로 처리한다. 원본 바이트와 과거 replay identity는 보존한다.
producer quality는 물리 버튼 고장 진단과 구분하며 공통 재시작 정책이나
START 버튼을 강제하지 않는다. 공개 선언 진단은 input으로 표기하고 기존
내부 sensor 분류는 유지한다.

참조 소프트웨어 producer는 값이 실제로 공급됐을 때만 새 타입별 관측을 제출한다.
clock-only frame은 Good 관측을 만들지 않는다. 초기 상태는 NotReady이고 기존
freshness 규칙에 따라 Stale이 될 수 있다. 정상 false와 0은 Good이다.
Simulator, console과 live adapter는 같은 canonical source를 유지한다.
Ghost Timeline은 명시적 품질 sample을 기록·재생하면서 live sink와 ledger를
바꾸지 않는다(Reference 4.2/6.8). 소스에 결합된 resource mode 검증은 canonical
Bool input을 인식한다. 서명된 composition package의 sensor-instance 정보는
전체 canonical source replay 후에만 승인한다. 과거 GFB10 프로필은 지원하지
않는 해당 필드를 bytecode 로드 전에 거부한다. GFB와 ABI는 바꾸지 않는다.
software producer, timeline, package 변조와 resource binding 회귀 검사가
이를 다룬다.

instance의 scalar output에서 다른 instance input으로의 내부 연결은 기존
타입별 `ok` 생성자를 재사용해 실제 계산값을 받는 쪽의 Result 계약으로
lift한다(Reference 6.2/6.4). 취득 관측이나 sample lineage는 생성하지 않는다.
받는 소스는 Result를 명시적으로 처리해야 한다. 계산 포트의 conditioning은
거부하며 이전 상태 feedback과 cycle 제한은 유지한다. 예를 들어
`connect B.previous <- A.previous;`는 물리 producer를 요구하지 않고 기존
확정 상태 경계를 유지한다. 기존 `map(fn)`과 `and_then(fn)`은 새로운 runtime
HOF 없이 순수 함수와 Result 반환 함수를 연결한다. native/WASM 상태 지연,
선언 순서와 Result 전파 회귀 검사가 이를 다룬다.

Reference 4.2의 준비 조건을 복원하는 버그 수정: `recover_after = 3 samples`는
고장 후뿐 아니라 초기 시작, reset과 source epoch 변경에서도 서로 다른 새
정상 관측 세 개를 요구한다. 이전에는 초기 시작/reset에서 이 조건을 건너뛰었다.
필터도 준비됐다면 세 번째 관측부터 사용할 수 있다. 중복 전달과 읽기는 수를
늘리지 않는다. fault, stale reception과 source reset은 새 준비 순서를 시작한다.
기본 one-sample 동작은 유지한다. Rust와 실제 plain/framed WASM 회귀 검사는
사용 불가 품질, 정상 false/0 및 명시적 ROP fault 전파를 보존한다.
시간 기반 annotation, ABI 또는 application 재시작 규칙은 추가하지 않는다.

기존 소스의 `map + debounce(stable_for: 2min) + Result case` 조합으로 시간
기준 준비도 검증했다. 새 문법은 없다. 첫 conditioned Good 관측부터 기간을
재며 deadline 이후의 새 Good 관측에서만 준비를 완료한다. clock-only scan과
중복 전달은 완료 조건을 만족하지 않는다. fault, stale과 epoch 변경은 준비를
다시 시작한다. `recover_after = N samples`는 N번째 관측부터 사용한다는 뜻이다.
처음 N개를 버리려면 기존 1..31 범위에서 N+1을 지정해야 한다.
plain/framed/native 회귀 검사가 이 조합을 다룬다.

bound resource mode binding은 canonical Bool input을 생성된 value rail에
연결하고 permission을 읽기 전에 짝인 OK rail을 검증한다. 사용할 수 없는
mode 관측은 기존 필수 Bool permission의 누락/타입 오류처럼 원자적으로
거부한다. false/OFF나 새 trip 정책으로 바꾸지 않는다. 같은 scan의 수정된
재시도 및 기존 소스에 명시된 admission, safe vector와 재무장 동작을
native/plain/framed 회귀 검사로 다룬다. GFRB/GFRS/GFB17 버전과 형식은 유지한다.

### 2026-10-03 — 보존 범위의 관찰 event gap 보고 ([#282](https://github.com/callin2/ghostflow-language/issues/282))

명시적 event와 completed snapshot을 분리해서 보존하는 소스에 결합된 참조 Host journal을 추가한다. sequence10의 소비자는 보존 범위가14부터 시작하면 누락 범위11–13과 원래 event14를 받으며 snapshot에서 만든 가상 event는 받지 않는다. 전체 발행을 원자적으로 검증하고 거부된 batch는 같은 scan에서 재시도할 수 있으며 cursor는 정확한 source/Program/schema/run identity에 결합한다. REF-05-022는 실제 native/framed-WASM trace, 전체 Host 전달 및 새 replay를 검증한다. 이 참조 API는 source 문법, Interaction snapshot v0, 물리 증거 또는 실행 환경의 최종 event 전송을 바꾸지 않는다.

### 2026-10-03 — source에 결합된 instance trace projection ([#291](https://github.com/callin2/ghostflow-language/issues/291))

REF-06-003 instance 표시와 trace projection을 위한 production 참조 어댑터를 추가한다. 이 어댑터는 activation 전에 supplied artifact를 다시 컴파일하여 정확한 root source, imported closure의 text/revision/digest, bytecode, manifest, source map 및 trace metadata를 검증한다. Presentation label은 실제 컴파일된 instance ID를 정확히 대상으로 해야 하며 별도 metadata로 남는다. 이 label은 instance를 rename하거나 source revision을 작성하지 않는다. Projection은 이제 `observeSourceTrace()` 결과를 사용하고, 방출된 source-map owner와 authored symbol에서 identity-keyed entry를 반환하며 private VM slot suffix를 public meaning으로 만들지 않는다. 잘못된 label, caller mutation 시도, 잘못된 source/manifest/closure provenance 및 다른 trace module identity는 projection 전에 거부된다. Source grammar, evaluator 또는 Reference semantics 변경은 없다.

### 2026-10-03 — Program에 결합된 임시 설정 ([#279](https://github.com/callin2/ghostflow-language/issues/279))

그룹 단위 Run/Until 운영 설정을 위한 참조 Host를 추가합니다. 임시 값은 직전 일반 값을 기록하고, 평가 전에 만료 또는 취소하며, 수명이나 복귀 유효성을 확인할 수 없으면 결정을 막습니다. 같은 Program에 대한 명시적 승인으로만 새 Run에 복원합니다. 잘못된 일반 값 대체는 전체 SettingsInvalid 경로를 따릅니다. 형식 있는 context 설정 origin(tag 2, temporaryReturn)은 검증된 복귀에서 이미 할당한 TimeSlots 행 식별자를 보존하며 일반 편집의 삭제 및 할당 검사는 유지합니다. 행위자 권한과 체크포인트 승인은 신뢰하는 Host 입력입니다. REF-05-018은 native/WASM의 전체 결과와 체크포인트 바이트를 비교합니다.

### 2026-10-03 — 서명된 재사용 source closure 보존 ([#309](https://github.com/callin2/ghostflow-language/issues/309))

Portable composition package는 이제 정확히 pin된 transitive source closure를 보존한다. 이전에는 서명 과정에서 provenance가 빠지고 검증이 문서 없이 import를 lowering하려 했다. 검증은 서명된 closure를 다시 컴파일하여 전체 bytecode, manifest 및 source-map identity를 비교한 뒤 target admission을 허용한다. 다시 서명한 instance 변조도 거부한다. REF-06-025는 native/WASM instance 격리와 검증된 package의 effect-free replay를 확인한다. 기존 package format과 plain-control replay 정책은 바뀌지 않는다.

### 2026-10-03 — dependency 및 ownership 거부 맥락 보완 ([#301](https://github.com/callin2/ghostflow-language/issues/301))

Reference §6.6의 진단 상세를 복원한다. 누락되거나 revision이 다른 import는
import alias, 영향받는 instance/port, 기대 revision/digest 및 실제 누락 또는
제공된 identity를 명시한다. 중복 supplier는 두 writer를 유지하고 영향받는
definition/instance/port, supplier 하나라는 기대, 실제 개수, pinned 근거와
교정 선택을 추가한다. 예를 들어 `pump`의 두 writer는 activation 전에
`Relay/east/pump`와 `Relay/west/pump`를 모두 명시하여 거부한다. 이전에는
이유와 writer 이름만 있었고 해당 contract 맥락이 빠져 있었다. 기존 error
class/category, 작성 위치, 첫 실패 순서 및 후보 거부는 유지한다. 진단 문구가
더 상세해지지만 source 문법, artifact 또는 ABI는 바뀌지 않는다. REF-06-015
거부 테스트와 수정된 source의 전체 native/framed-WASM 실행/replay로 검증한다.


### 2026-10-03 — 혼합 UTC Range와 비공개 config snapshot 복구 ([#503](https://github.com/callin2/ghostflow-language/pull/503))

Reference §§3.5–3.6과 §5의 설정 관측 동작을 복구하는 버그 수정이다.
GFB20에서 config로 선택한 `DailySlots` Range와 일반 UTC `Daily` Range를
함께 로드한다. 이전에는 일반 schedule 때문에 activation이 실패했다.
완료 scan snapshot은 공개 설정과 함께 선언한 비공개
`config internal: Bool = true;`를 수락한다. 모든 compiled config의 정확한
runtime 식별자, source 기본값과 emission provenance 검사는 유지하며 공개
descriptor만 투영한다. 기존 native/framed-WASM 동등성 및 설정 provenance
테스트가 혼합 activation·실행과 비공개 행 변조를 검증한다. format/ABI 변경이나
Device·하드웨어 검증을 주장하지 않는다.

### 2026-10-02 — 경쟁하는 두 output writer 식별 ([#300](https://github.com/callin2/ghostflow-language/issues/300))

조합 duplicate-supplier 진단은 두 원본 writer endpoint를 모두 명명하거나 root
output expression과 instance connection을 구분한다. 예를 들어
`connect pump <- east.pump`와 `connect pump <- west.pump`는 여전히 activation
전에 거부되며 이제 `east.pump`와 `west.pump`를 함께 식별한다. 이전에는 공유 sink만
명명했다. 기존 진단 종류, 정본 두 번째 writer 위치와 거부 동작을 유지한다.
last-writer 정책, arbitration이나 artifact/ABI 변경을 도입하지 않는다. Reference
§6.5의 정확한 테스트는 writer·선언 순서 양쪽, expression과의 혼합 충돌 및 별도
channel의 native/framed-WASM 전체 결과 일치를 검증한다.

### 2026-10-02 — transitive import cycle의 닫는 edge에서 진단 ([#298](https://github.com/callin2/ghostflow-language/issues/298))

컴파일러는 닫는 import edge의 revision/digest를 검사하기 전에 원본 위치에서
executable import cycle을 보고한다. 이전에는 순환 digest 불일치가 구조적 cycle을
가렸다. 예를 들어 pinned `root -> A -> B -> A`는 B가 A를 import하는 위치에서
cycle로 거부된다. 순환이 없는 import는 여전히 모든 정확한 immutable revision과
UTF-8 source digest를 요구한다. resolver, fallback이나 artifact format은 바뀌지
않는다. 두 dependency의 canonical 테스트는 저장된 전체 closure 재검증, 변조 거부,
원본 위치의 누락·floating·불일치 pin과 native/framed-WASM 전체 실행 결과를 확인한다.
이는 Reference §6.4의 구체적 cycle 거부를 복구하는 수정이며 package나 배포 정책을
채택하지 않는다.

### 2026-10-02 — 설정 관측을 source 기본값과 수락 emission에 연결 ([#273](https://github.com/callin2/ghostflow-language/issues/273))

설정 stream이 행별 수락 emission revision과 적용 position을 불변 source 식별자 및 전역
settings revision과 구분해 유지한다. 초기 5분 Duration은 다른 Bool 수정 후에도 override가
아니며 같은 값의 성공 emission도 이후 override다. 현재 fault는 과거 성공값·기본값의
유효값 fallback이나 성공 전용 override 없이 fault를 표시한다. 새 설정 Interaction schema는
source 기본값을 포함한 명시적 버전 0.4이고 snapshot은 전역·행 provenance를 연결한 0.2다.
legacy 0.3/0.1 설정 문서는 원래 검증과 digest를 유지하며 설정이 없는 문서는 변경하지 않는다.
context checkpoint 버전 4가 metadata를 저장하고 초기값·allocator·이력·최신 revision·atomic
position 불일치를 owner 변경 전에 거부한다. 실제 canonical native/framed-WASM 테스트가
전체 outcome·설정·checkpoint, 권한/VM rollback과 checksum을 복구한 의미적 변조를 검증한다.
실행 descriptor binding·publishing 식별자·Device 채택·하드웨어 검증은 주장하지 않는다.

### 2026-10-02 — what-if 재생 입력 누락 보고 ([#304](https://github.com/callin2/ghostflow-language/issues/304))

제한된 reference host가 event-sourced 기록 prefix checkpoint에서 plain control의 실제
source-bound ghost branch를 실행한다. 각 미래 프레임은 완전한 기록 입력과 센서 sample을
요구하며 누락되면 branch 실행 전에 보고한다. fault sample을 포함한 명시적 가상 입력은
synthetic provenance를 표시해야 한다. 새 일회용 runtime이 원본 기록과 이후 live 실행을
보존한다. canonical native/WASM 테스트는 전체 VM trace·상태·requested/safe 출력을 비교한다.
이 프로파일은 같은 Program과 가상 binding을 사용한다. 외부 메모리 checkpoint,
settings/schedule, Device 실행과 환경 모델은 범위 밖이다.

### 2026-10-02 — keyed TimeSlots Range의 atomic 중첩 검증 ([#267](https://github.com/callin2/ghostflow-language/issues/267))

Reference §§3.5–3.6은 하루를 나누는 정수 분 grid에서 `TimeSlots<G,N>`로 선택한
UTC `DailySlots<G>`와 양의 고정 Duration을 GFB20/control-v20으로 실행한다.
이전에는 이 keyed Range 형식을 거부했다. 08:00 `range(20min)`을
`[08:00, 08:15]`로 바꾸는 live 제안은 설정/scan transaction 전체를 거부하고,
맞닿는 `[08:00, 08:20]`은 성공한다. preflight는 이미 admit한 제거된 key도
보호한다. retime은 occurrence identity를 유지하고, key 제거는 admit한 작업을
유지하며, 추가/재추가는 새 key와 신뢰할 수 있는 추가 baseline을 사용한다.
변경된 key는 신뢰할 수 있는 wall time 없이는 atomic하게 거부한다. 빈 목록은
유효하고 승인된 fault는 새 plan을 만들지 않으며 과거 key를 보존한다. GFRG4는
keyed 설정, allocator, baseline과 consumed history를 저장하고 restore에서 검증하되
timer를 재개하지 않는다. 이전 consumer는 새 format을 거부하며 GFRG1/2/3은 별도로
유지한다. REF-03-078은 원래의 정적 slots/live Duration 중첩 사례를 포함하여 실제
native/WASM trace, 전체 checkpoint와 rollback을 비교한다. 비 UTC/DST, calendar,
live TimeSlots와 Duration의 조합, Run cancellation 정책은 이 profile 밖에 있다.

### 2026-10-02 — 영속 확인 없는 accounting admission 차단 ([#269](https://github.com/callin2/ghostflow-language/issues/269))

Reference §3.10 `on_unknown = block`을 복원하는 버그 수정이다. 현재 revision에 영속
확인이 없는 ledger는 reservation, revision 또는 persistence를 바꾸기 전에 rolling
reservation admission을 거부한다. 이전에는 `initializeEmpty`의 저장이 실패해 읽기가
Unknown이어도 5초 reservation을 생성할 수 있었다. 누락·손상 ledger는 계속 차단하며
pending 정확한 재시도도 명시적 `persistPending` 복구 전에는 차단한다. 복구 후 알려진
중복은 멱등성을 유지한다. REF-03-080은 같은 canonical count-fault-to-false program과
source에서 유도한 보호 policy의 실제 native/WASM ABI trace, 전체 ledger와 admission
결과를 비교한다. source-bound 참조 host admission이며 자동 VM/resource 또는 물리
binding은 아니다. source grammar와 직렬화 ABI format은 바뀌지 않는다.

### 2026-10-02 — live scalar Range 시작 설정이 활성 occurrence를 재시각화 ([#266](https://github.com/callin2/ghostflow-language/issues/266))

Reference §3.5는 이제 고정 Duration을 가진 제한된 실행 가능 UTC Daily Range profile에서 scalar `Daily.at` source로 `TimeOfDay` config를 받을 수 있다. 성공한 원자적 live settings event는 이미 admit한 occurrence를 original local date와 새 유효 시작 시각으로 다시 계산하며 같은 occurrence ID와 due ledger를 유지한다. 08:00 `range(10min)`이 08:04에 admit된 뒤 08:07에 08:08로 편집되면 즉시 일시 비활성화되고 08:08에 다시 active가 되어 08:18에 끝난다. 08:02로 편집하면 08:12에 끝난다. GFB19 encoding은 start config id를 담는다. calendar, 비 UTC, multi-slot, Periodic, live start+Duration 조합은 static metadata로 fallback하지 않고 거부한다. Checkpoint는 승인된 scalar start 설정과 소비한 history를 저장·검증하지만 active timer를 재개하지 않는다. REF-03-077은 native/WASM framed parity test로 검증한다.

### 2026-10-02 — live Range Duration 설정이 활성 occurrence를 재시각화 ([#265](https://github.com/callin2/ghostflow-language/issues/265))

Reference §3.5의 `range(duration)`은 이제 work calendar가 없는 실행 가능한 UTC Daily/DailySlots GFB12 Range에서 `Duration` config를 받을 수 있다. 성공한 원자적 live settings event는 frozen planned start에서 활성 occurrence를 다시 계산한다. 08:00 계획을 08:04에 10분으로 admit한 뒤 08:07에 12분으로 편집하면 같은 occurrence가 유지되고 08:12에 끝난다. 5분으로 편집하면 event 위치에서 종료한다. 새 due pulse나 occurrence ID를 만들지 않는다. 승인된 duration은 GFRGv2 checkpoint에 보존되어 복구 뒤 다음 occurrence도 live 값을 쓴다. 잘못된 typed 값은 기존 settings-fault 결정이 되며 승인된 duration을 바꾸지 않는다. REF-03-076은 native/WASM trace와 checkpoint parity를 검증한다. GFB12 encoding은 duration 0 sentinel 다음 기존 config id를 쓰며, 이전 GFB12 consumer는 이 새 encoding form을 거부한다.

Live Range config는 runtime loader와 동일하게 컴파일 시 양수인 최소 Duration을
요구한다. 지원하지 않는 calendar binding과 중첩을 만드는 live 제안은 명시적으로
거부하며, 거부한 envelope는 settings revision과 전체 context checkpoint를
변경하지 않는다. clock trust가 unknown이거나 wall 보정으로 날짜가 바뀌어도
이미 admit한 frozen origin으로 재시간화를 수행한다.

### 2026-10-02 — 영속 이벤트 count의 불완전 상태 ([#268](https://github.com/callin2/ghostflow-language/issues/268))

WASM accounting adapter는 알려진 ledger의 최신 revision에 영속 저장 승인이
없으면 `LedgerIncomplete`을 반환한다. 이전에는 이벤트 저장이 실패한 뒤에도
초기화 당시의 `LedgerMissing`을 유지했다. 누락·손상 ledger는 각각의 fault를
유지하며, 저장 승인에 성공하면 정확한 count로 복구된다. REF-03-079는 실제
native/WASM control trace와 직렬화된 ledger를 비교한다. 내부 production 변환
경계 테스트는 수십억 이벤트를 할당하지 않고 `CountOverflow`를 검증한다.

### 2026-10-02 — 영속 rolling 예산 설명 ([#260](https://github.com/callin2/ghostflow-language/issues/260))

Reference §4.15에 실제 Rust ledger를 읽는 소스 바인딩 reference host 조회를
추가했다. 영속 revision, 예산 거부와 조건부 가장 빠른 해제 시각을 제공한다.
겹친 [0,20s]/[10s,30s] interval, 60s window, 30s 한도, 5s 제안은 OFF animation과
무관하게 64.999s에 거부하고 65s에 허용한다. REF-04-066은 복구/activation과
영속 승인 전 Unknown을 검증한다. 소스 한도를 복사하고 동결하여 caller의
메타데이터 변경이 검증된 소스 정책을 위반하던 버그를 수정했다. 이전에는 공개
한도를 99s로 바꾸면 허가되지 않은 예약을 허용했지만 이제 변경 시 예외를 던지고
불일치 예약을 거부한다. 수정 전후 probe와 불변 바인딩 회귀 검증이 복구된 계약을
확인한다. 추가 query export를 위해 WASM을
재빌드해야 하지만 GFB/snapshot 형식은 유지된다. 신뢰 증거, owner 내부 revision,
통합 한계는 [host 계약](docs/ROLLING-BUDGET-EXPLANATION.ko.md)을 참고한다.

### 2026-10-02 — 제한된 적응 제안 검증 버그 수정 ([#258](https://github.com/callin2/ghostflow-language/issues/258))

Reference §4.14 정책 경계가 컴파일 descriptor에서 빠졌고 reference host가 제안의
변화량 한도를 검증하지 않았다. 이제 컴파일 시 typed 경계를 검사하고 전달하며 새
`AdaptationSettingsHost`가 신뢰된 actor 권한과 모든 property를 검증한 후 기존
Rust atomic 설정 event 하나를 제출한다. 20%→30%로 시간당 10% 한도를 소비한 뒤
30%→25%를 포함하는 두 property 제안은 값과 revision을 바꾸지 않고 모두 거부한다.
REF-04-064가 실제 WASM 활성화와 snapshot, rolling 절대 변화량, 정확한 Int/Duration
격자, 제한된 식별자·이력 검증을 확인한다. GFB/WASM ABI는 그대로지만 경계가 필수이므로
기존 adaptation manifest를 다시 생성해야 한다. 이 reference profile은 설정
checkpoint 복구나 API/Device 통합을 제공하지 않는다.
### 2026-10-02 — 재시작 수명 주기 입력

Control은 정확한 reserved `RestartReason`과 `restart_event` 입력을 선택할 수 있다.
Compiler는 기본 control profile을 보존하면서 순서가 있는 enum metadata를 추가 GFB19
envelope에 기록하고 검증한다. Framed native/WASM 호스트는 활성화 전에 하드웨어가
확인한 원인과 부팅 pending bit를 초기화해야 한다. Core가 두 값을 주입하고 호출자의
덮어쓰기를 거부한다. 이벤트는 거부된 scan 뒤에도 true를 유지하고 처음 성공적으로
commit된 뒤 지운다. 이는 이벤트 기반 복구만 지원하며 VM과 timer 상태는 복원하지 않는다.
일반 enum input과 `on_restart` 문법은 계속 지원하지 않는다.

### 2026-10-02 — Station 원자적 mode 진입 binding 버그 수정 ([#250](https://github.com/callin2/ghostflow-language/issues/250))

Reference §4.10은 같은 tick의 충돌 mode 진입을 모두 거부한다. 기존 WASM
어댑터는 `enter()`만 노출하여 Stopped에서 Manual 다음 Configure를 순차 호출하면
Manual이 선택될 수 있었다. 이제 `enterBatch([{requestId: 5n, ...claim,
mode: 'Manual'}, {requestId: 6n, ...claim, mode: 'Configure'}])`가 기존 Rust의
원자적 계약을 호출하여 변경이나 지연 진입 없이 둘 다 거부한다. 호스트는 여전히
관측한 Stop을 진입 및 새 작업보다 먼저 처리한다. 기존 단일 진입 export,
source profile 및 GFB/GFS 형식은 그대로이며 batch 호출자는 추가된
`gf_station_enter_batch` export가 필요하다. REF-04-052는 native/WASM 동등성,
Stop cleanup과 명시적 재시도, 잘못된 batch와 오래된 claim 검사를 포함한다.

### 2026-10-02 — 합성 EMA signal 실행 ([#237](https://github.com/callin2/ghostflow-language/issues/237))

Reference §4.3의 이름 있는 numeric EMA 단계를 공유 Rust VM의 유한 상태로
컴파일한다. 이전에는 `signal smooth = ema(moisture, alpha: 0.5);`를 거부하여
문서의 sensor median → EMA 합성을 실행할 수 없었다. EMA는 upstream Result와
원래 물리 sample identity를 소비한다. 중복 sample과 clock-only tick은 recurrence를
바꾸지 않으며 fault는 기억을 비우고 provenance를 보존한다. upstream의 준비·복구
조건과 freshness를 그대로 따른다. 단일 source EMA마다 scalar 슬롯 세 개와 source
identity 슬롯 두 개를 사용하며 source epoch 변경은 reseed한다. bytecode/ABI 형식
변경이나 암묵적인 recovery 정책을 추가하지 않는다. 지원되는 단계는 단일 물리
source를 가진 numeric SensorFault Result를 요구한다. REF-04-024 native VM/plain/framed
WASM trace와 atomic rollback·invalid contract 회귀 검증으로 복원된 동작을 확인한다.

### 2026-10-01 — 근무 달력 경계의 실행 ([#225](https://github.com/callin2/ghostflow-language/issues/225))

Reference §3.8의 `calendar_is` Result 식과 불변 UTC Daily work/off-day range를
GFB18 및 `GhostFlow/control-v18`의 공유 Rust context engine으로 실행한다.
이전에는 채택된 이 표면의 실행 lowering이 없었다. host는 식별된 calendar snapshot을
공급하고 Rust는 missing, coverage 밖, expiry fault를 보존한다. Result를 명시적인
fault 처리 없이 부정하여 허가로 만들 수 없다. 자정을 넘는 work range는 거부한다.
`23:45`와 `range(15min)`, `00:00`와 `range(15min)`을 각각 별도 선언으로 나눈다.
정확히 자정에 끝나는 range는 유효하며 일반 UTC range의 기존 동작은 유지한다.
제한된 profile은 명시적인 UTC binding을 요구한다. shift 귀속, 비 UTC Range 정책,
Run overlap 규칙을 추가하지 않는다. 이전 loader는 GFB18을 거부한다.
정확한 REF-03-041 oracle은 `tests/reference-calendar-boundary.test.mjs`와
공유 core/native/WASM 검증으로 확인한다.

### 2026-10-02 — 현재 Periodic 패키지의 서명된 승인

기존 패키지 검증기는 GFB11에서 config 전용 서두만 허용하여 현재 컴파일러의
`config interval: Duration = 15min` 및 `schedule cycle: Periodic` 결과를
거부했습니다. 이제 서명된 GFB11/control-v10 패키지는 스칼라 config,
instant anchor, 생성 입력 및 schedule 설명자가 바이트코드와 일치하는
범위에서 이 Periodic 형식을 승인합니다. 다른 schedule 종류와 미지원
서두는 계속 거부합니다. 기존 소스·서명 검증과 config 범위 검사,
Device 승인은 그대로 필요합니다. 회귀 검사에서는 서명된 REF-03-036이
native target loader에 도달하며, 재서명한 설명자 바꿔치기는 그 전에
거부됩니다. [Device 이슈 #74](https://github.com/callin2/farm-device/issues/74)의
의도된 패키지 경로를 복구합니다.

### 2026-10-01 — 바인딩된 작성 상태 출처 버그 수정 ([#158](https://github.com/callin2/ghostflow-language/issues/158))

유한 바인딩 자원 프로필에서 의도 anchor와 연결한 작성 Bool 상태도 브라우저 API로
컴파일하고 완료된 scan의 관찰값을 생성합니다. 이전에는 실행 불가능한 descriptor에
의도 anchor를 붙이면 실행 trace 배열이 없어 literate 소스 위치 변환이 실패했습니다.
이제 descriptor는 명시적인 빈 출처 구조를 제공하고, 바인딩은 실제로 낮춘 프로그램의
실행 바인딩을 유지하며 descriptor의 의도 anchor와 링크만 추가합니다. 없는 필드에서
실행 메타데이터를 추정하지 않습니다. `tests/bound-resource-control.test.mjs`에서
정규 상태·anchor 위치와 실제 WASM의 `remembered` 관찰값이 `true`에서 `false`로
바뀌는 것을 검증합니다.

### 2026-10-01 — 브라우저 바인딩 자원 모듈 ([#158](https://github.com/callin2/ghostflow-language/issues/158))

공개 브라우저 컴파일러가 바인딩 자원 컴파일·검증·trace 관찰을 재수출합니다.
이식 가능한 런타임 경로는 `runtimes/wasm/bound-resource-control.mjs`이며,
현재 Node 경로는 동일한 구현과 writer 레지스트리를 재수출합니다. 유한 GFB17
정책과 Rust 실행 의미는 바뀌지 않습니다. 하나의 realm 안에서는 비동기 생성
대기부터 writer 자원을 예약합니다. Worker를 나누는 설치는 공유 호스트
레지스트리가 필요하며 이 API는 물리적 보장을 제공하지 않습니다.

검증된 자원 descriptor도 명시적인 문서·리비전 식별자로 상호작용 스키마를
생성할 수 있습니다. 바인딩 시 실행 바이트에 맞는 모듈 식별자를 다시 생성하고,
검증은 위조된 스키마 메타데이터를 거부합니다. 기존 정규 매핑·실행 동등성·불일치
검사를 유지하며 `tests/browser-toolchain.test.mjs`와
`tests/bound-resource-control.test.mjs`에서 브라우저 그래프·생성 대기 writer·폐기
후 재생성을 검증합니다.

### 2026-10-01 — 바인딩된 유한 자원 제약 실행 ([#158](https://github.com/callin2/ghostflow-language/issues/158))

Reference §4.8에서 소스 검사와 실행 가능한 자원 바인딩을 구분합니다.
이전 `constraints Shared for station { ... }`는 검사된 비실행 설명자만
생성했습니다. 이제 `compileBoundResourceControl(checked, binding)`은 Bool
GFB1 v1/v3 요청 제어를 보호하는 GFB17 프로필을 생성합니다. 바인딩은 정본
소스·설명자·설치 리비전·안정된 자원 ID·완전한 유한 모드/출력 매핑을
고정합니다. 각 그룹은 하나의 exclusive 활동 집합 또는 require-only 실행을
지원하며, 여러 exclusive 문장을 합쳐 해석하지 않고 거부합니다.
모든 출력은 명시적인 보호가 필요하며, 누락된 바인딩과 미지원
프로필은 안전하게 거부합니다. 출력이나 물리 안전 시퀀스를 암묵적으로 제공하지 않습니다.

이식 가능한 Rust 제약 실행부가 입장과 최종 논리 출력 투영을 소유합니다.
충돌하는 새 활동은 기존 소유자를 대체하거나 숨은 대기열에 진입하지 않습니다.
예측 가능한 시작 전 위반은 새 출력 동작 없이 입장을 거부합니다. 실행 중
위반에는 true 값도 포함하는 작성된 안전 벡터를 적용하며, 복구에는 중립
요청 뒤 새 요청이 필요합니다. 겹치는 필수 그룹은 AND로 결합하고 충돌하는
안전 값은 거부합니다. 기존 로컬 필수 조건도 유지합니다. 호스트 소유의
하나의 레지스트리가 지원하는 모든 작성자를 관리하며 중복 소유는 거부합니다.
명시적 활성화와 매 scan의 일치하는 바인딩 정체성이 일반 tick/scan 우회를
막습니다. 평가 실패 시 제약·VM·결정 증거를 함께 롤백합니다.

바인딩 없는 컴파일은 비실행으로 유지하며, 사용자는 정확한 바인딩과 보호된
API를 명시적으로 선택합니다. 회계·import·Station 권고 검사·고정 Station
임대는 기존 계약을 유지합니다. 이 유한 논리 프로필은 문맥·연속/PID 실행,
협력하는 다중 제어기 중재, 물리 Driver 채택이나 하드웨어 확인을 구현하지
않습니다. 완전한 한·영 예제는 `examples/bound-resource-execution.ghost.md`입니다.
회귀 증거는 실제 native/plain/framed WASM 및 참조 시뮬레이션, 바인딩 위조,
입장, 모든 출력을 OFF로 만들지 않는 위반 응답, 복구, 작성자·우회 거부를 포함합니다.

결정 trace로 현재 wasm32 framed replay 헤더가 프레임당 192바이트에서
200바이트로 증가합니다(세 프레임은 24바이트 추가). planner는 실제 컴파일러
레이아웃을 계산합니다. 기존 temporal 예산과 과거 보고서는 유지하므로,
호출자는 최대 replay 예산에 이 헤더 비용을 포함해야 합니다.

### 2026-10-01 — control-owned 제약 그룹 정리 ([#157](https://github.com/callin2/ghostflow-language/issues/157))

Reference §4.8에서 local 출력, 공유 자원, accounting 적용 범위를 구분합니다.
이제 control 하나에서 기존 Bool 출력 규칙을
`constraints Local { require at safe_output pump => valve; }`로 묶습니다.
이전에는 그룹 밖에서만 수용했습니다. 그룹은 기존 native/WASM 출력 projection,
fixed-point 차단과 회복 의미를 유지하며 소스에 연결된 규칙 관찰도 보존합니다.

기존 targeted 문법 `constraints Shared for resource { ... }`를 같은 control
안에서 검사합니다. 명시적인 `safe { alias = false; ... }` 값은 유한한 Bool
자원을 모두 포함하고 필수 predicate를 만족해야 합니다. false를 모든 자원에
안전한 값으로 추론하지 않습니다. 공유 계약은 #158의 binding·enforcement
전까지 명시적으로 실행 불가능한 descriptor만 만들며, 제약을 조용히 제거해
실행 bytecode를 만들 수 없습니다. import·instance·connect와 accounting limit의
기존 의미는 보존합니다. 독립 `ghostrules` profile은 실제 Station demo와 Station
WASM 소비자를 위해서만 유지하고 제한된 계약을 별도로 문서화합니다.
물리 output ABI나 안전 시퀀스는 추가하지 않습니다. 그룹 소스는 새 컴파일러로
재컴파일하며, 기존 그룹 밖 규칙은 계속 유효합니다.
참조 논리 mapping 검사는 정본 source/artifact 해시, 안정 resource identity와
유한한 Bool 입력·출력 port를 고정하고 누락·불일치·위장 binding을 거부한다.
실행 권한을 주지 않으며, 완전한 소프트웨어 전용 예제는
`examples/shared-constraint-contract.ghost.md`다.
검증은 완전한 `examples/constraint-envelope.ghost.md`, 문법 및 잘못된 safe 값,
실제 native/plain/framed-WASM 동등성, 누락 참조, 미지원 권고 단계와 binding
없는 실행 거부를 포함합니다.

### 2026-10-01 — accounting 전용 artifact profile ([#210](https://github.com/callin2/ghostflow-language/issues/210))

실행 가능한 accounting source는 `on_time` account만 있고 context를 생성하는
표현식이 없어도 `GhostFlow/control-v10`을 선택한다. 이전에는
`account used = on_time(pump, stage: applied, persistence: durable);`가
control-v1을 유지할 수 있어 기존 accounting metadata가 있어도 표준 source에
바인딩하는 WASM ledger가 거부했다. 문서화된 binding 계약을 복구하며 syntax,
GFB bytes, ledger ABI는 바꾸지 않는다. 다시 컴파일하면 profile이 수정된다.
Reference §3.4는 그대로다. REF-03-020은 일정·불규칙 partition의 실제 native/WASM
역사적 rolling 계산을 partial overlap과 snapshot replay까지 비교한다.
제어 admission, 실시간 cutoff, 물리 receipt 검증은 이 수정의 범위 밖이다.

### 2026-10-01 — 공유 Solar/config 실행 ([#145](https://github.com/callin2/ghostflow-language/issues/145))

이전에 compiler가 거부했던 Solar와 live typed configuration 합성을 이제 하나의
staged Rust context에서 실행한다. 예를 들어
`when = case enabled { ok(v) => v; fault(_) => false; };`는 일반 제어와 같은
현재 Result를 읽는다. `when`이 참조한 config fault는 작성한 fault 분기가 true를
반환해도 `Unknown(SettingsFault)`를 보존한다. 무관한 fault는 Solar를 억제하지
않는다. 복구는 catch-up 없이 기준선을 세우고 실패한 평가는 event/occurrence를
소비하지 않는다. 과거 성공 값이 occurrence를 허용하는 것을 막기 위한 변경이다.
[Reference §3.5](docs/reference/03-time-and-schedules.md#35-schedule의-공통-의미)와
[실행 안내](docs/SOLAR-CONFIG-EXECUTION.ko.md)를 참조한다.
GFB16/tag16은 control-v15와 불변 컴파일 binding을 검증하는 GFSF6 Solar 사실을
선택한다. GFCX3 wrapper는 유지하고 GFES subtype3 Solar state를 추가한다.
명시 호환 결정으로 구체적인 standalone Solar #28/#29 consumer와 calendar를
포함한 비Solar GFSF5 profile을 유지한다. 거부된 공유 source의 fallback은 아니다.
이전 loader는 GFB16을 거부한다. compiler와 native/WASM/ghostsim 회귀는 의존성
변조, 현재 fault/복구, rollback, durable 중복 억제를 다룬다. literal DailySlots
혼합과 #153 Window/Run 중첩은 범위 밖이다. Device 채택이나 물리 운전을 주장하지 않는다.

### 2026-10-01 — 공휴일 실행과 불변 달력 합성

Daily의 `on = day\`holiday\`; calendar = public_days;`는 typed HolidayCalendar의
membership을 shared Rust core에서 실행하며 근무/휴무 일정과 함께 사용할 수 있다.
공휴일 membership은 작업 예외와 독립적이다. Node reference adapter는
검토된 한국 2026–2027 사실과 명시 base/override 합성을 제공하고 새 ID, 내용 revision,
출처를 유지한다. 현장 주간/공휴일 작업 정책은 명시한다. 부재·만료·coverage 밖은
Unknown을 유지한다. 공유 binding은 같은 snapshot을 요구하며 revision 내용은
tick과 durable restore를 가로질러 불변이다. [Reference §3.8](docs/reference/03-time-and-schedules.md#38-dst-자정과-work-calendar)과
[provider 안내](docs/CALENDAR-PROVIDERS.ko.md)를 참조한다.
공휴일 실행은 GFB15/control-v14를 사용하고 GFSF5는 유지한다. GFCXv3은 제한된
달력 history를 저장하고 v1/v2 checkpoint를 거부한다. 이전 loader는 새 header를
거부한다. 요일 문법 [#155](https://github.com/callin2/ghostflow-language/issues/155)는
별도 작업이다. provider, compiler, native/WASM/ghostsim과 checkpoint 회귀는
host 실행을 검증하며 Device나 물리 운전을 증명하지 않는다.

### 2026-10-01 — one-shot At pulse ([#154](https://github.com/callin2/ghostflow-language/issues/154))

`schedule appointment: At { at = datetime\`2026-01-01T08:00:00Z\`; ... }`이
이제 shared Rust core, WASM host와 ghostsim에서 절대 시점의 단일 pulse로
컴파일되고 실행된다. 공통 policy 여섯 개는 필수다. 이 제한된 profile은
pulse/trusted-only/baseline/skip을 받고 다른 basis와 timezone/DST/cancellation
field는 거부한다. trusted crossing은 한 번 admit하며 false, gap과 지난
boot/recovery baseline은 terminal miss로 소비한다. 거부된 scan은 소비하지
않으며 같은 program의 checkpoint 복원은 reboot 뒤 dedup을 유지한다.
GFB14/control-v13으로 이전 loader는 fail closed한다. scan transport는 그대로다.
서명된 portable packaging은 아직 지원하지 않는다. [Reference §3.5](docs/reference/03-time-and-schedules.md#35-schedule의-공통-의미)를 참조한다.
compiler와 native/WASM/ghostsim 경계, 회복, rollback과 checkpoint 회귀 검사를
추가했다. 논리 admission은 물리 실행을 주장하지 않는다.

### 2026-10-01 — portable 적응 전략 메타데이터

Portable package는 컴파일러가 생성한 쌍으로 된 adaptation descriptor를 받습니다.
정본 소스 replay와 native decoded strategy/query binding은 재서명된 descriptor나
bytecode 변경을 거부합니다. 선택 Bool feedback은 native/WASM 실행에서 부재 시
baseline과 명시적인 존재 시 전략을 유지합니다. GFB, wire 형식, ABI와 서명 정책은
변하지 않습니다. [Portable package](docs/PORTABLE-PACKAGE.ko.md#적응-전략-descriptor)를 참조합니다.


### 2026-09-30 ? 검증된 중복 제약 대체 ([#31](https://github.com/callin2/ghostflow-language/issues/31))

컴파일은 독립적인 bounded effect 검증 후 인접한 동일 순서의 Bool 출력 제약을
병합할 수 있다. 예를 들어 연속된 두 `require pump => valve;` 선언은 하나의
실행 검사와 두 원본 출처를 유지한다. 변환된 source map과 결합된 관찰은 host v2
형식을 사용한다. 제거된 검사는 검증된 파생 대체 근거를 가지며 실행된 것으로
보고하지 않는다. 기존 lowering은 미증명 상태를 유지한다. 이 한정된 조각 밖의
프로그램은 원래 경로를 유지한다. GFB 명령, native/WASM ABI와 원본 문법은
바뀌지 않는다. 이전 host metadata consumer는 v2를 거부하며, 해당 package는
replay를 우회하지 않고 canonical source에서 다시 빌드해야 한다.
[대체 계약](docs/CHECKED-CONSTRAINT-REPLACEMENTS.md)과 compiler, proof 변조,
source recovery, native/WASM parity 회귀를 참조한다.

### 2026-10-01 — 명시적 native 개발 서명 정책

Native portable-package verifier는 발행자 인증에 대한 명시적 개발 우회를 제공한다.
기존 API는 강제 검증을 유지한다. 서명이 없거나 신뢰하지 않는 package도 동일한
integrity, compatibility, loader 검사를 통과해야 한다. 우회 결과는
`DevelopmentBypass`와 빈 accepted key 배열을 명시한다. Device profile을 활성화하거나
DSL/VM semantics를 바꾸지 않는다. Native package regression은 strict rejection,
개발 admission, 잘못된 signature metadata, 유지된 payload/source/bytecode/binding
rejection을 검증한다.

### 2026-10-01 — bounded 자연 사건 fallback ([#29](https://github.com/callin2/ghostflow-language/issues/29))

Reference §3.4는 Solar/Tide의 `clock = hold_trusted(5min, terminal: skip)`와 Solar의 `fallback = fixed_time(time`06:00`, terminal: skip)`을 허용한다. 이전에는 trusted-only clock과 skip fallback만 받았다. hold는 엄격한 duration 경계에서 만료되며 anchor/uncertainty 부재는 fail closed한다. fallback은 회복과 checkpoint에서도 같은 source-date Solar identity를 소비한다. facts provider가 IANA civil time을 변환하며 모호하거나 존재하지 않는 시간은 skip한다. 확장 정책은 GFB13/control-v12와 Solar GFSF6을 선택한다. 기존 bytes는 그대로이며 이전 pinned runtime은 GFB13을 거부한다. 서명 portable-package GFB11 profile은 좁게 유지한다. 회귀 검증: `natural-fallback-compiler.test.mjs`, `natural-fallback-runtime.test.mjs`, core `solar_tape`. 실행 결과는 별도로 보고하며 물리 Device 검증을 주장하지 않는다.

### 2026-10-01 — pause 중 Solar 관측 ([#402](https://github.com/callin2/ghostflow-language/issues/402))

명시적 paused observation은 작성된 program 실행이나 scan 생성 없이 Solar terminal
identity를 유지한다. 예를 들어 pause 중 관측한 occurrence는 resume/reboot 뒤에도
소비된 상태다. 이전에는 native observation을 생략하면 resume 때 해당 occurrence가
실행될 수 있었다. Program-logical time은 멈출 수 있으며 실제 wall/trust는 그대로
공급한다. 잘못된 관측은 원자적으로 거부한다. `schedule_module`과 pin을 고정한 Device
adapter regression이 경계를 검증한다. Syntax, GFB/WASM ABI, 일반 lifecycle interface는
추가하지 않는다.

### 2026-10-01 — 영속적인 framed Solar admission ([#400](https://github.com/callin2/ghostflow-language/issues/400))

Rust owner API는 이제 GFB5 Solar scan을 frame으로 실행하고 정확한 program의
유한 terminal occurrence identity를 내보내고 복원한다. 이전에는 Device consumer가
재시작 후 native Solar 중복 억제를 보존할 수 없었다. 예를 들어 첫 scan 전에
`solar_checkpoint()`를 복원하면 소비한 occurrence를 유지하고 새 boot에서는 clock
baseline을 새로 설정한다. 잘못되거나 일치하지 않거나 capacity를 넘는 checkpoint는
원자적으로 거부한다. Host는 ON을 게시하기 전에 admission을 저장해야 한다.
`schedule_module` test가 복원, framed rollback, retry를 검증한다. Source syntax,
GFB, WASM ABI는 그대로다. 물리 구동을 주장하지 않으며 남은 civil checkpoint API를
제공하지 않는다.

### 2026-10-01 — 유한한 estimate-basis 근거 API ([#398](https://github.com/callin2/ghostflow-language/issues/398))

portable core는 불변 reference와 유한 capacity 아래 명시적인 requested 또는
acknowledged-write history를 승인한다. native/WASM은 정확한 실행 출처, 원본 receipt
시간, 선언된 coverage, 알려진/알 수 없는 uncertainty를 보존한다. 잘못된 입력은 원자적으로
거부한다. gap, context 변경, 실패/불확실 write는 원인과 함께 연속성을 무효화한다.
근거 API만 추가하며 source syntax, Result/Quality 상태, 수치 모델, temporal 권한은 없다.
기존 sensor 산술과 measured-only admission은 그대로다. 실행 가능한 추정 선언과 보정 기간
예제는 parent #385에 남는다.

### 2026-09-30 — 불변 UTC Range 실행 ([#152](https://github.com/callin2/ghostflow-language/issues/152))

UTC Daily와 비어 있지 않은 정적 DailySlots `range(duration)` control이 GFB12로 실행된다. admission은 반열린 계획 interval의 남은 시간만 사용하며 cancellation은 occurrence를 소비한다. 활성 종료는 wall 보정과 clock trust 상실 중에도 monotonic time을 사용한다. checkpoint 복원은 중복 방지를 유지하지만 활성 timer는 재개하지 않는다. 다른 허용된 Range 변형은 descriptor로 유지한다. compiler, native/WASM/ghostsim parity와 실패 경계 test가 이 제한된 범위를 검증하며 물리 장치 검증을 주장하지 않는다. 이전 bytecode consumer는 새 형식을 명시적으로 거부한다.

### 2026-09-30 — 무시되던 input 초기값 거부 ([#151](https://github.com/callin2/ghostflow-language/issues/151))

버그 수정, Reference §1.6: 기존에는 `input x: Bool = false;`를 파싱한 뒤 초기값을
조용히 버렸다. 이제 canonical literate 문서를 포함한 원본 소스의 `=` 위치에서
오류가 발생한다. `input x: Bool;`로 바꾸고 host에서 값을 공급한다. 암묵적인
기본값이나 fallback은 도입하지 않는다. State 초기화와 타입만 선언하는 output은
바뀌지 않는다. `tests/compiler.test.mjs`에서 초기값 거부, 소스 위치, state·output을
포함한 유효한 host 입력 선언을 검증한다. `tests/control-host.test.mjs`는 실제 WASM으로
입력 누락 거부와 명시적인 true·false 값을 검증한다. GFB/ABI 변경은 없다.

### 2026-09-30 — 네이티브 시나리오 Percent 입력 버그 수정

네이티브 시나리오 실행기는 이제 0..100 범위(양 끝 포함)의 유한한 `Percent` 입력을
받으며 초기 입력과 입력 변경 action 모두 숫자 값을 그대로 보존한다. 기존에는 공개
시뮬레이터가 입력을 검증해도 네이티브 전달 경로에서 잘못된 타입으로 거부했으며,
프로그래밍 예제 E32도 실패했다. 예를 들어 `input level: Percent;`에 host 값 `33.5`를
공급하면 `33.5`를 유지한다. 잘못된 값과 nominal 타입 불일치는 계속 거부한다.
기존 Percent 계약(Reference §2.1)을 복구하며 소스 이행이나 GFB/ABI 변경은 없다.
네이티브 `scenario_scan` 단위 테스트, `tests/ghostsim.test.mjs`,
`tests/ghostsim-input-validation.test.mjs`, `tests/programming-book-simulation.test.mjs`의
E32로 검증한다. [#151](https://github.com/callin2/ghostflow-language/issues/151)의 선행 수정이다.

### 2026-09-29 — 고정 sensor·함수 합성 ([#377](https://github.com/callin2/ghostflow-language/issues/377))

Reference §6.4의 sensor 연결과 import 순수 함수가 미지원 거부 대신 실행된다.
예: `connect high.air <- air;`는 root 원본 sample을 `high`의 변경하지 않은 sensor
conditioning에 공급한다. Payload·선택성·sample 간격은 일치해야 한다. 함수·지역 이름은
격리한다. 공개 root sensor는 `manifest.sensors`에 둔다. 이 프로그램을 활성화하는
consumer는 `manifest.sensorInstances` routing을 지원해야 한다. 기존 단독 프로그램과
GFB·WASM·frame 인터페이스는 바뀌지 않는다. `tests/composition-execution.test.mjs`는
filter·fault·recovery·stale·rollback·잘못된 연결·provenance·native/WASM conditioning
frame 일치를 검사한다.

### 2026-09-29 — 명시적 상대습도 비율 ([#371](https://github.com/callin2/ghostflow-language/issues/371))

Reference §2.9는 기존에 거부하던 `RelativeHumidity / RelativeHumidity -> Number`를
허용한다. 예를 들어 `60%RH / 100%RH`는 작성한 공기 VPD 계산에 사용할 `0.6`이다.
그 밖의 RH 산술, 서로 다른 물리량의 나눗셈, 암묵적 숫자 변환은 계속 금지한다.
상수·동적 0 나눗셈은 기존 진단·tick 거부를 따른다. 기존 나눗셈 bytecode를 사용하며
GFB/ABI 변경이나 소스 이행은 없다. `tests/relative-humidity-ratio.test.mjs`에서 상수,
nominal 경계 거부, native/WASM 결과를 검증한다.

### 2026-09-28 — framed 민간 시간 일정 버그 수정 ([#366](https://github.com/callin2/ghostflow-language/issues/366))

수정 전에는 framed 민간 시간 일정이 거부됐다. 이제 `Daily`와 `DailySlots`는 동일한
Rust 코어를 사용한다. 활성화는 `{bootEpoch, terminalCapacity}`를 받는다. Provider는
GFSF v2/v3 일정 사실을 스캔 시점에 별도로 제공한다. 일치하는 WASM export가 필요하다.
발생 승인과 원장은 Rust가 소유한다. 호스트는 전체 입력과 일정 사실 패킷을 검증하며 런타임 `due`,
`ok`, `fault` 값을 계산하지 않는다. 확인된 거부는 롤백되어 같은 프레임으로 재시도할
수 있고, 커밋 후 실패는 커밋 결과를 보존한다. Framed Solar는 계속 지원되지 않는다.

회귀 테스트는 `tests/framed-control-host.test.mjs`와
`crates/ghostflow-core/tests/schedule_module.rs`에 있다.
[Framed ControlRuntime 문서](docs/FRAMED-CONTROL-HOST.ko.md)를 참고한다.
