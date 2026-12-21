# MortalOS

**[한국어 데모 시작](https://mortal-os.com/ko/)** · [English](README.md) · [기술 문서](docs/ENGINEERING_REFERENCE.md) · [Apache 2.0](LICENSE)

**파일을 처음 만든 브라우저를 닫은 뒤에도 다른 브라우저에서 같은 이력을 이어 갈 수 있을까요?**

MortalOS는 [아스트란티스](https://developers.astrantis.net/en/company)가 개발 중인 초기 오픈소스 프로젝트입니다.
파일을 복사하면 내용은 같아도 누가 다음 변경을 기록할 수 있는지는 알 수 없습니다.
MortalOS에서는 이력에 다음 항목을 서명해 추가할 권한을 **보관권**이라고 부릅니다.
공개 기록으로 누구나 이력을 검증할 수 있고, 보관권은 두 참여자가 인계에 서명할 때 넘어갑니다.

데모에서는 브라우저 A와 B가 각자의 키를 만듭니다. A가 B에 보관권을 넘기고 종료하면
B가 파일을 복구하고 같은 식별자로 다음 기록을 남깁니다.

| 확인할 항목 | A에서 생성 | B에서 수락 | A 종료 후 B에서 계속 |
| --- | --- | --- | --- |
| 다음 기록에 서명할 수 있는 브라우저 | A | B | B |
| 기록 순서(Sequence) | 1 | 2 | 3 |
| 식별자 | 최초 발급 | 유지 | 유지 |

## 두 브라우저에서 체험하기

**서로 다른 Chrome 프로필 두 개**와 `hello`처럼 짧은 문장을 저장한 테스트 파일을 준비하세요.
같은 프로필의 탭은 저장 공간을 공유합니다. 파일 크기는 **1바이트 이상 128 KiB 이하**여야 합니다.
민감한 내용이 담긴 파일은 피하고 참여 링크는 비공개로 유지하세요.

1. **A** · [한국어 데모](https://mortal-os.com/ko/)에서 파일을 선택하고 **브라우저 A에서 생성**을 누릅니다.
2. **B** · A에서 복사한 참여 링크나 QR 코드를 두 번째 프로필에서 열고 **브라우저 B에서 참여**를 누릅니다.
3. **A → B** · A에서 **A → B handoff 승인**을 누릅니다. B에서 **B에서 보관권 수락**을 누르고 Sequence가 **2**가 될 때까지 기다립니다.
4. **A** · A에서도 인계 완료를 확인한 뒤 **브라우저 A 권한 제거**를 누르고 A를 닫습니다.
5. **B** · **브라우저 B에서 계속**을 누릅니다. **복구한 바이트 다운로드**로 파일을 내려받아 원본과 비교합니다.

**성공하면** B의 식별자(`organism_id`)는 그대로이고 Sequence가 **3**으로 올라갑니다.
이때 데모는 B에 저장한 복구용 사본 세 개 중 하나를 일부러 손상시킵니다.
B는 손상된 사본을 걸러 내고 나머지 두 개로 파일을 바이트 단위까지 동일하게 복구합니다.
**Canonical evidence 확인**을 열면 서명된 기록을 살펴볼 수 있습니다.

**A를 먼저 닫았다면** B가 A의 서명이 담긴 인계 제안을 이미 받았는지 확인하세요.
제안을 받았다면 A를 닫은 뒤에도 보관권을 수락할 수 있습니다. 제안을 받지 못했다면 인계를 마칠 수 없습니다.

## 이 실험에서 확인할 수 있는 범위

- **전송 경로** · 파일은 WebRTC로 두 브라우저 사이에서 직접 전송됩니다. 중계 서버는 연결 신호와 공개 기록을 전달합니다. 직접 연결이 막힌 환경에서는 파일을 전송할 수 없습니다.
- **권한 검증** · 두 브라우저는 각자의 개인 키를 보관하고 인계 기록을 직접 검증합니다. 중계 서버에는 보관권을 결정할 권한이 없습니다.
- **복구 한계** · 사본 세 개가 모두 B에 있어 B의 저장 공간을 잃으면 함께 사라질 수 있습니다. 이 데모는 기밀성이나 모든 사본의 삭제를 보장하지 않습니다. 원본은 따로 보관하세요.

브라우저 외에 Node.js SDK와 CLI로도 사용할 수 있습니다. 기능별로 어디까지 검증했는지는
[검증 범위와 근거](docs/CLAIM_MATRIX.md)에 정리되어 있습니다.

## 로컬에서 실행하기

개발 도구를 실행하려면 Node.js **22.12 이상**과 npm이 필요합니다.

```sh
git clone https://github.com/astrantis3/mortalos.git
cd mortalos
npm ci
npm run dev:lab
```

A에서 터미널에 표시된 주소의 `/ko/` 경로를 열고 위 순서를 따라 하세요.
로컬 서버에 중계 기능과 모델 응답 예제가 포함되어 있어 Cloudflare나 OpenAI 인증 정보가 필요 없습니다.

## 더 알아보기

아래 문서는 영어로 작성되어 있습니다.

| 관심 분야 | 관련 문서 |
| --- | --- |
| SDK와 CLI 사용법 | [코드 예제](docs/ENGINEERING_REFERENCE.md#public-continuity-api-and-cli) · [자원 계약](docs/RESOURCE_CONTRACT.md) |
| 보관권 인계 원리 | [프로토콜](docs/PROTOCOL.md) · [아키텍처](docs/ACCESS_ARCHITECTURE.md) · [위협 모델](docs/THREAT_MODEL.md) |
| 문제 해결 | [브라우저 호환성](docs/BROWSER_PARTICIPANT_COMPATIBILITY.md) · [거부 코드](docs/REJECTION_CODES.md) |
| 검증 기록 | [요구사항별 테스트](docs/TRACEABILITY.md) · [이전 문서](docs/archive/README.md) |
| 개발 참여 | [기여 방법](CONTRIBUTING.md) · [구현 계획](docs/IMPLEMENTATION_PLAN.md) · [에이전트 협업 규칙](docs/AGENT_COLLABORATION.md) |

[전체 문서](docs/README.md) · [외부 라이선스 고지](THIRD_PARTY_NOTICES.md)
