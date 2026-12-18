<!-- translation-source: .github/pull_request_template.md -->
[영문 원문](pull_request_template.md)
## 인증 변경 전 필수 확인

인증·보안 설계, 검토, 수정, 설정, 배포 전 [프로그램과 보드 권한 분리 기준](https://github.com/callin2/farm_studio_system/blob/e5b15920fc110c6432b0240b9acd25688054497f/docs/design/PROGRAM-AUTH-TO-BE.ko.md)과 제공자의 실제 규격·구현을 읽는다. 읽지 못하거나 지침이 충돌하면 멈추고 알린다. 농부의 원본은 연결·기기 키와 분리하고, 파일 소지로 조작을 허용하지 않는다.

모든 인증 변경 전에 기준의 양식으로 **초기화·연결 삭제, 고장 교체, 여러 하우스, 보드 구매 전** 각각의 원본·권한·배선·운전 영향을 설명하고 **사용자(소유자) 본인의 명시적 사전 허락**을 받는다. 연결·저장 작업이라도 제어함 번호·공개키로 저장본을 찾는 조회 키 등 접근·신뢰 조건을 바꾸면 적용한다. 개발 예외·복구·키·서명도 포함한다. 허락 전이나 허락 범위 밖에서는 읽기 전용 조사와 제안만 한다. 일반 작업·시연 위임이나 자동 배포 절차는 허락이 아니다.

인증 영향과 네 사례 설명·사전 허락 기록 링크(비밀값 제외), 또는 해당 없음의 근거:

## 문제와 변경 후 동작

Issue / 계약 ID와 필요한 문서 경로:
정확한 base SHA / candidate SHA / source 및 fixture 경로:
허용된 수정 범위와 선행 조건:

## 독립 oracle과 검증

기대 결과와 그 권위 있는 출처(이 구현으로 생성하지 않은 값):
Before / after 명령, exit code, 결과, 정확한 artifact/report identity:
경계 / 실패 사례, 그리고 보호 조건을 의도적으로 약화했을 때의 결과:
회귀 검사와 남은 한계(host / Device / physical):

## 바뀐 근거를 별도로 검토

- [ ] 보호 규칙의 제거나 약화를 기대값 수정과 별도로 검토했습니다.
- [ ] oracle 변경, 사라진 assertion, 삭제/skip/todo 처리된 test, runner-list 변경을 검토했습니다.
- [ ] 요구사항 status, testIds, locator digest, pendingReason 변경을 검토했습니다.
- [ ] 구현과 그 test가 같은 오해를 공유할 위험을 설명했습니다. native/WASM 일치는 이식성 근거일 뿐입니다.
- [ ] 정당한 명세 변경에는 권위 있는 근거와 별도의 의미 검토를 인용했습니다.
- [ ] 관련 양언어 문서/changelog와 필수 저장소 gate를 그대로 유지했습니다.

참조: [범위를 제한한 기여 패키지](../docs/AI-CONTRIBUTION-PACKAGE.ko.md).
