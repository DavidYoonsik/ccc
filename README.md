# Flow Studio 로컬 에이전트

내 컴퓨터에서 켜 두는 작은 MCP 서버입니다. Flow Studio 화면의 대화와 문구 검수의 답을, 이 컴퓨터에
로그인되어 있는 Claude Code나 Gemini CLI(내 구독)로 만듭니다.

- 이 컴퓨터(`127.0.0.1:47880`)에서만 듣습니다. 설치할 때 정한 Flow Studio 서버의 화면만 받아들이고, 그 서버하고만
  통신합니다.
- 구독의 로그인 정보는 이 컴퓨터를 떠나지 않습니다. `claude`나 `gemini` 프로그램을 질문마다 한 번 실행할 뿐입니다.
- 파일은 둘 중 하나만 있으면 됩니다. 같은 일을 합니다.
  - `flow_local_agent.js`: Node 18 이상. macOS, Windows.
  - `flow_local_agent.py`: Python 3. macOS.

## 준비

1. Claude Code 또는 Gemini CLI를 설치하고 로그인해 둡니다.
2. Flow Studio 화면 → 프로젝트 → 도구 → "내 컴퓨터" → "연결 방법" → "연결 명령 만들기"를 눌러 내 토큰을 만듭니다.
   나온 명령에서 `--server` 뒤의 주소와 `--token` 뒤의 값만 씁니다. 토큰은 그때만 보입니다.

## 설치 (한 번)

```bash
git clone -b flow-local-agent https://github.com/DavidYoonsik/ccc.git flow-local-agent
```

```bash
cd flow-local-agent
```

macOS (터미널):

```bash
sh flow_local_agent_setup.sh install --server <서버 주소> --token <내 토큰>
```

Windows (PowerShell):

```powershell
powershell -ExecutionPolicy Bypass -File flow_local_agent_setup.ps1 install --server <서버 주소> --token <내 토큰>
```

설치 스크립트는 이 컴퓨터에 Node.js 18 이상이 있으면 그것을 쓰고, 없으면 로컬 에이전트 전용으로 공식 배포본을
받아 둡니다(nodejs.org, macOS 약 56MB · Windows 약 95MB). 받은 파일은 스크립트에 적힌 체크섬과 같을 때만 쓰고,
로컬 에이전트의 폴더 안에만 둡니다. 관리자 권한을 묻지 않고, 컴퓨터의 다른 프로그램에는 영향이 없습니다.
Node.js가 이미 있다면 `node flow_local_agent.js install …`을 바로 실행해도 됩니다.

`install`은 파일을 내 컴퓨터의 Flow Studio 폴더에 복사해 두고, 컴퓨터에 로그인할 때마다 저절로 켜지게 합니다.
받은 폴더는 설치 뒤에 지워도 됩니다.

설치한 뒤 화면에서 "연결 확인"을 누르고, 대화나 문구 검수에서 "내 컴퓨터의 구독으로 답하기"를 켭니다.

## 그 밖의 명령

| 하려는 일 | 명령 |
|---|---|
| 창을 열어 둔 동안만 켜기 | `node flow_local_agent.js --server <서버 주소> --token <내 토큰>` |
| 내 폴더의 글 파일도 답에 쓰기 | 위 명령 끝에 `--folder <폴더 경로>` |
| 지우기 (설치한 것, 보관한 토큰, 함께 받은 Node.js) | `sh flow_local_agent_setup.sh uninstall` (Windows: 위 PowerShell 명령의 `install …` 자리에 `uninstall`) |

## 새 버전 받기

```bash
git pull
```

그 뒤 `install` 명령을 한 번 더 실행합니다. 설치된 것은 복사본이라, 받기만 해서는 바뀌지 않습니다.
서버 주소가 바뀌었을 때도 새 주소로 `install`을 다시 실행합니다.
