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

답은 Claude Code 또는 Gemini CLI가 만듭니다(Claude 데스크톱 앱은 이 프로그램이 아닙니다). 둘 다 없는
컴퓨터에서는 설치 명령이 Anthropic의 공식 설치 프로그램으로 Claude Code를 함께 설치하고, 로그인이 안 되어
있으면 브라우저를 열어 로그인을 받습니다. 직접 설치해 두었다면 그대로 씁니다. 자동 설치를 원하지 않으면
`FLOW_LOCAL_AGENT_NO_CLAUDE=1`을 앞에 붙여 실행합니다. 그리고 설치 명령에 넣을 값 두 개를 준비합니다.

### 서버 주소 (`--server`)

Flow Studio 화면을 여는 주소입니다. 브라우저 주소창에서 `#` 앞까지를 씁니다.

| 화면을 여는 주소창 | 서버 주소 |
|---|---|
| `http://localhost:47900/#team=…` | `http://localhost:47900` |
| `https://flow-studio.example.com/#team=…` | `https://flow-studio.example.com` |

브라우저에서 화면을 여는 주소와 여기 넣는 주소가 같아야 합니다. 다르면 화면이 로컬 에이전트에 연결되지 않습니다.
서버 주소가 바뀌면 새 주소로 다시 설치합니다.

### 내 토큰 (`--token`)

Flow Studio 화면에서 버튼을 눌러 만듭니다.

1. Flow Studio에 내 계정으로 로그인합니다.
2. 프로젝트를 열고, "도구" 단계의 **"내 컴퓨터"** 줄에서 **"연결 방법"**을 펼칩니다.
3. **"연결 명령 만들기"**를 누릅니다.
4. 나온 명령에서 `--token` 뒤의 값이 내 토큰입니다. 같은 명령의 `--server` 뒤에 서버 주소도 있습니다.

- 토큰은 버튼을 누른 그때만 보입니다. 창을 닫으면 다시 볼 수 없고, 다시 누르면 새 토큰이 만들어집니다.
- 토큰은 내 계정으로 프로젝트에 접근하는 열쇠입니다. 사람마다 각자 만들고, 메신저나 문서에 붙여 공유하지 않습니다.
- 토큰에는 만료일이 있습니다(명령 아래 안내에 나옵니다). 끝나면 새 토큰으로 다시 설치합니다.

git으로 받지 않아도 된다면, 3번에서 나온 "한 번 설치" 명령을 그대로 복사해 실행하는 것으로 끝납니다. 서버 주소와
토큰이 이미 채워져 있습니다.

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
| 내 폴더의 파일을 프로젝트 지식에 넣기 | 폴더를 연결한 뒤 대화에서 파일을 짚어 "지식에 넣어줘"라고 합니다. pdf, docx, xlsx, html, md, csv 등을 있는 그대로 서버에 보냅니다. 연결한 폴더 밖의 파일과 숨김·비밀 파일은 보내지 않고, 프로젝트를 고칠 수 있는 사람만 됩니다 |
| 지우기 (설치한 것, 보관한 토큰, 함께 받은 Node.js) | `sh flow_local_agent_setup.sh uninstall` (Windows: 위 PowerShell 명령의 `install …` 자리에 `uninstall`) |

## 새 버전 받기

```bash
git pull
```

그 뒤 `install` 명령을 한 번 더 실행합니다. 설치된 것은 복사본이라, 받기만 해서는 바뀌지 않습니다.
서버 주소가 바뀌었을 때도 새 주소로 `install`을 다시 실행합니다.
