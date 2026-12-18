# 모바일 발급 파일 검증 자료 · W03

[인터페이스 원본 관리](https://github.com/callin2/farm_studio_system/blob/177cbfe59728d088ff8aa6c5ce285c9984fa86be/docs/WORK-GUIDANCE.ko.md#인터페이스-원본-관리) · [형식과 서명 원문](PORTABLE-PACKAGE.md) · [이전 위치](https://github.com/callin2/farm-studio-android/blob/2b09887f15fad886926764a043799f49b30f65b1/docs/design/ANDROID-INTERFACES.ko.md#w03)

이 자료는 한 발급본의 필드·바이트 대조용이다. v1 전체에 적용하는 기본값이 아니다. W는 모바일 제작 API, A는 Android 소비자, H는 SHA-256 소문자 16진수, T는 문자열, N은 정수, B는 불리언이다. L12와 U04–08은 같은 바이트를 전달한다. 단말 설치 허용이나 현행 컴파일러의 재현을 증명하지 않는다.

### W03 파일 내부 · L12/U04~08 공통

아래 JSON 한 줄 **끝 LF 포함** 3192 B, 전체 H `1d83b8bc90ef3300b48f1f28f79f58ed13eafed2f25b49d1074424c53ee60ec7`. 보관 `official-switch.gfpk` 시험본이다. Ed25519 공개키 표준 Base64 `ma2fWrAzexCqkZ892g8Vm23SV0k0mOyWo8gl58wwoqI=`. W는 payload 정규 JSON, A는 `{"format":"GhostFlow/portable-package-v1","payload":` 직후부터 유일한 `,"payloadSha256":` 직전까지의 UTF-8 원바이트를 검증한다. 키 오름차순, 공백 없이, 슬래시 재이스케이프 금지. 이 바이트의 H가 payloadSha256이고 서명 대상은 H 문자열이 아니라 이 바이트 자체다. 서명 한 건, 아래 키 ID·순서와 끝부분 고정, 끝 LF 한 개 또는 없음. 각 contentBase64를 풀어 sha256 확인. source는 ASCII `<!-- FarmDevice/shared-gfb30-v1 ` + 설계 H + ` -->` + LF이고 그 자체의 H `93128a88511332c95798a15e0b26fe70b091c8a8d13a70460c57d0ba2491e611`가 설치 원문이다. 파일 identity.bindingRevision은 ASCII `FarmDevice/shared-gfb30-v1`의 H 앞에 sha256:을 붙인 값으로 현장 배정과 다르다. GFB1 뒤 LE16 30, byte[6]은 L06 featureBits, 비트 4(값 4)는 budget ABI 여부다. W는 version 문자열 "30", A는 getInt로 읽는다. manifest는 코드 H·control-v30·빈 inputs·Bool 센서 permit와 출력 relay 하나씩, requiredCapabilities와 일치한다.

|방향|위치·키 경로|형·범위·단위|필수·생략·기본값 / 의미|
|---|---|---|---|
|IN RES|`file.format`|T|고정 규격 GhostFlow/portable-package-v1|
|IN RES|`file.payload`|객체|아래 항목의 묶음|
|IN RES|`file.payload.bytecode`|객체|아래 항목의 묶음|
|IN RES|`file.payload.bytecode.contentBase64`|T|표준 Base64 원본|
|IN RES|`file.payload.bytecode.format`|T|고정 규격 GFB1|
|IN RES|`file.payload.bytecode.sha256`|H|해당 원본 바이트 H|
|IN RES|`file.payload.bytecode.version`|T|문자열 30|
|IN RES|`file.payload.format`|T|고정 규격 GhostFlow/portable-payload-v1|
|IN RES|`file.payload.identity`|객체|아래 항목의 묶음|
|IN RES|`file.payload.identity.bindingRevision`|T|배정 지문 sha256:+H (파일 내부는 공통 규격 지문)|
|IN RES|`file.payload.identity.compilerRevision`|T|고정 컴파일러 Git SHA|
|IN RES|`file.payload.identity.requiredCapabilities`|배열|sensor·actuator 각각 하나|
|IN RES|`file.payload.identity.requiredCapabilities[]`|객체|아래 항목의 묶음|
|IN RES|`file.payload.identity.requiredCapabilities[].kind`|T|요구 장비 종류 또는 원문 종류|
|IN RES|`file.payload.identity.requiredCapabilities[].name`|T|sensor permit / actuator relay|
|IN RES|`file.payload.identity.requiredCapabilities[].type`|T|bool|
|IN RES|`file.payload.identity.runtimeAbi`|T|예시 `"GhostFlow/unified-scan-v1"`|
|IN RES|`file.payload.identity.runtimeSemantics`|T|예시 `"GhostFlow/runtime-semantics-v1"`|
|IN RES|`file.payload.manifest`|객체|아래 항목의 묶음|
|IN RES|`file.payload.manifest.contentBase64`|T|표준 Base64 원본|
|IN RES|`file.payload.manifest.format`|T|고정 규격 GhostFlow/control-v30|
|IN RES|`file.payload.manifest.sha256`|H|해당 원본 바이트 H|
|IN RES|`file.payload.source`|객체|출처 또는 원문 지문|
|IN RES|`file.payload.source.contentBase64`|T|표준 Base64 원본|
|IN RES|`file.payload.source.filename`|T|예시 `"shared-gfb30.ghost.md"`|
|IN RES|`file.payload.source.format`|T|고정 규격 GhostFlow/source-document-v1|
|IN RES|`file.payload.source.kind`|T|요구 장비 종류 또는 원문 종류|
|IN RES|`file.payload.source.mediaType`|T|예시 `"text/markdown; profile=ghostflow-literate"`|
|IN RES|`file.payload.source.sha256`|H|해당 원본 바이트 H|
|IN RES|`file.payload.sourceMap`|객체|아래 항목의 묶음|
|IN RES|`file.payload.sourceMap.contentBase64`|T|표준 Base64 원본|
|IN RES|`file.payload.sourceMap.format`|T|고정 규격 GhostFlow/source-map-v1|
|IN RES|`file.payload.sourceMap.sha256`|H|해당 원본 바이트 H|
|IN RES|`file.payloadSha256`|H|서명 원문 H|
|IN RES|`file.signatures`|배열|아래 항목의 묶음|
|IN RES|`file.signatures[]`|객체|아래 항목의 묶음|
|IN RES|`file.signatures[].algorithm`|T|예시 `"Ed25519"`|
|IN RES|`file.signatures[].keyId`|T|공개키 H (파일은 발급자 ID)|
|IN RES|`file.signatures[].signatureBase64`|T|Ed25519 서명 64 B 표준 Base64|

```json
{"format":"GhostFlow/portable-package-v1","payload":{"bytecode":{"contentBase64":"R0ZCMR4AAA0ATW9iaWxlQ29udHJvbAEAAAADABgAX19nZl9zZW5zb3JfdmFsdWVfcGVybWl0ARUAX19nZl9zZW5zb3Jfb2tfcGVybWl0ARgAX19nZl9zZW5zb3JfZmF1bHRfcGVybWl0AgAAAQAHAGNvbnRyb2wAAAAAFgAAAAEIAGFjdHVhdG9yBQByZWxheQECAQAAAAEABQByZWxheQEtAAAAAwEAHgYAAwAAHwIAAQADAQAeBAAgHwUAAwIAIRMDAQAeBAAgHwEAIzgIAAAAAAA=","format":"GFB1","sha256":"2e08a930015b26698d36eb4d50a3f8c32361b0d27bc1d6adfabd51308561d63d","version":"30"},"format":"GhostFlow/portable-payload-v1","identity":{"bindingRevision":"sha256:3918af7f48b521f336c7c37f90193b9297a06c26e305073b973d3bb524b7ac82","compilerRevision":"866e7b30a9202a562e224cb2e28ae9167b4004f7","requiredCapabilities":[{"kind":"actuator","name":"relay","type":"bool"},{"kind":"sensor","name":"permit","type":"bool"}],"runtimeAbi":"GhostFlow/unified-scan-v1","runtimeSemantics":"GhostFlow/runtime-semantics-v1"},"manifest":{"contentBase64":"eyJieXRlY29kZVNoYTI1NiI6IjJlMDhhOTMwMDE1YjI2Njk4ZDM2ZWI0ZDUwYTNmOGMzMjM2MWIwZDI3YmMxZDZhZGZhYmQ1MTMwODU2MWQ2M2QiLCJjb25maWdzIjpbXSwiZm9ybWF0IjoiR2hvc3RGbG93L2NvbnRyb2wtdjMwIiwiaW5wdXRzIjpbXSwibmFtZSI6Ik1vYmlsZUNvbnRyb2wiLCJvdXRwdXRzIjpbeyJuYW1lIjoicmVsYXkiLCJ0eXBlIjoiQm9vbCJ9XSwic2NoZWR1bGVzIjpbXSwic2Vuc29ycyI6W3siZmF1bHRJbnB1dCI6Il9fZ2Zfc2Vuc29yX2ZhdWx0X3Blcm1pdCIsImZpbHRlciI6bnVsbCwibmFtZSI6InBlcm1pdCIsIm9rSW5wdXQiOiJfX2dmX3NlbnNvcl9va19wZXJtaXQiLCJyZWNvdmVyU2FtcGxlcyI6MSwic2FtcGxlTXMiOm51bGwsInN0YWxlTXMiOjI1MCwidHlwZSI6IkJvb2wiLCJ2YWxpZE1heCI6bnVsbCwidmFsaWRNaW4iOm51bGwsInZhbHVlSW5wdXQiOiJfX2dmX3NlbnNvcl92YWx1ZV9wZXJtaXQiLCJ3aW5kb3ciOm51bGx9XSwic2lnbmFscyI6W10sInRpbWVycyI6W119","format":"GhostFlow/control-v30","sha256":"f1039a61c6915811d38fe412e8c7a3dc8011912f5f2cc0563f40c103db296b7d"},"source":{"contentBase64":"PCEtLSBGYXJtRGV2aWNlL3NoYXJlZC1nZmIzMC12MSBjYzNjMjgzNTM2Njk2NDU1NWVjYzI0OTMxN2NiOTU1Zjg0MWJmMmFlNGFiNjE5YzRmYmY4YzE5MjkxNzM3Yzk2IC0tPgo=","filename":"shared-gfb30.ghost.md","format":"GhostFlow/source-document-v1","kind":"literate","mediaType":"text/markdown; profile=ghostflow-literate","sha256":"93128a88511332c95798a15e0b26fe70b091c8a8d13a70460c57d0ba2491e611"},"sourceMap":{"contentBase64":"eyJieXRlY29kZVNoYTI1NiI6IjJlMDhhOTMwMDE1YjI2Njk4ZDM2ZWI0ZDUwYTNmOGMzMjM2MWIwZDI3YmMxZDZhZGZhYmQ1MTMwODU2MWQ2M2QiLCJmb3JtYXQiOiJHaG9zdEZsb3cvc291cmNlLW1hcC12MSIsImxpbmVzIjpudWxsLCJub2RlcyI6W10sInNvdXJjZURvY3VtZW50Ijp7ImZpbGVuYW1lIjoic2hhcmVkLWdmYjMwLmdob3N0Lm1kIiwiZm9ybWF0IjoiR2hvc3RGbG93L3NvdXJjZS1kb2N1bWVudC12MSIsImtpbmQiOiJsaXRlcmF0ZSIsInNoYTI1NiI6IjkzMTI4YTg4NTExMzMyYzk1Nzk4YTE1ZTBiMjZmZTcwYjA5MWM4YThkMTNhNzA0NjBjNTdkMGJhMjQ5MWU2MTEiLCJ0ZXh0IjoiPCEtLSBGYXJtRGV2aWNlL3NoYXJlZC1nZmIzMC12MSBjYzNjMjgzNTM2Njk2NDU1NWVjYzI0OTMxN2NiOTU1Zjg0MWJmMmFlNGFiNjE5YzRmYmY4YzE5MjkxNzM3Yzk2IC0tPlxuIn0sInRyYWNlTWV0YWRhdGEiOm51bGx9","format":"GhostFlow/source-map-v1","sha256":"ab109272d34ea92851a48a2afabb30f1bbf5a2d21fe4f9cdbd65e6d654648e40"}},"payloadSha256":"95808781446abb74123e5d6060a583167874c31a97c579f467da1aeb33ad0214","signatures":[{"algorithm":"Ed25519","keyId":"dev-fd45c277-0f5b-4287-8453-af3058ca1d1b-090fa430c661fd49238df8b4","signatureBase64":"DtvfeTx8xcddmPJizUlMSbEJe1hzonQbKu8sp0AjtxbEh8SrOgtiSHECtZggIPcF8rGEQeq9CPMoI7DY5euoBw=="}]}
```

manifest 디코딩 결과:

|방향|위치·키 경로|형·범위·단위|필수·생략·기본값 / 의미|
|---|---|---|---|
|IN RES|`manifest.bytecodeSha256`|H|실행 코드 H|
|IN RES|`manifest.configs`|배열|아래 항목의 묶음|
|IN RES|`manifest.format`|T|고정 규격 GhostFlow/control-v30|
|IN RES|`manifest.inputs`|배열|입력 / 출력 역할별 값, installation에서는 단자명|
|IN RES|`manifest.name`|T|논리 이름|
|IN RES|`manifest.outputs`|배열|입력 / 출력 역할별 값, installation에서는 단자명|
|IN RES|`manifest.outputs[]`|객체|아래 항목의 묶음|
|IN RES|`manifest.outputs[].name`|T|논리 이름|
|IN RES|`manifest.outputs[].type`|T|설정 종류, 온도는 Temperature|
|IN RES|`manifest.schedules`|배열|아래 항목의 묶음|
|IN RES|`manifest.sensors`|배열|아래 항목의 묶음|
|IN RES|`manifest.sensors[]`|객체|아래 항목의 묶음|
|IN RES|`manifest.sensors[].faultInput`|T|예시 `"__gf_sensor_fault_permit"`|
|IN RES|`manifest.sensors[].filter`|null|예시 `null`|
|IN RES|`manifest.sensors[].name`|T|논리 이름|
|IN RES|`manifest.sensors[].okInput`|T|예시 `"__gf_sensor_ok_permit"`|
|IN RES|`manifest.sensors[].recoverSamples`|N|예시 `1`|
|IN RES|`manifest.sensors[].sampleMs`|null|예시 `null`|
|IN RES|`manifest.sensors[].staleMs`|N|예시 `250`|
|IN RES|`manifest.sensors[].type`|T|설정 종류, 온도는 Temperature|
|IN RES|`manifest.sensors[].validMax`|null|예시 `null`|
|IN RES|`manifest.sensors[].validMin`|null|예시 `null`|
|IN RES|`manifest.sensors[].valueInput`|T|예시 `"__gf_sensor_value_permit"`|
|IN RES|`manifest.sensors[].window`|null|예시 `null`|
|IN RES|`manifest.signals`|배열|아래 항목의 묶음|
|IN RES|`manifest.timers`|배열|아래 항목의 묶음|

```json
{"bytecodeSha256":"2e08a930015b26698d36eb4d50a3f8c32361b0d27bc1d6adfabd51308561d63d","configs":[],"format":"GhostFlow/control-v30","inputs":[],"name":"MobileControl","outputs":[{"name":"relay","type":"Bool"}],"schedules":[],"sensors":[{"faultInput":"__gf_sensor_fault_permit","filter":null,"name":"permit","okInput":"__gf_sensor_ok_permit","recoverSamples":1,"sampleMs":null,"staleMs":250,"type":"Bool","validMax":null,"validMin":null,"valueInput":"__gf_sensor_value_permit","window":null}],"signals":[],"timers":[]}
```
