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

macOS 또는 Windows (Node):

```bash
node flow_local_agent.js install --server <서버 주소> --token <내 토큰>
```

macOS (Node가 없을 때):

```bash
python3 flow_local_agent.py install --server <서버 주소> --token <내 토큰>
```

`install`은 파일을 내 컴퓨터의 Flow Studio 폴더에 복사해 두고, 컴퓨터에 로그인할 때마다 저절로 켜지게 합니다.
받은 폴더는 설치 뒤에 지워도 됩니다.

설치한 뒤 화면에서 "연결 확인"을 누르고, 대화나 문구 검수에서 "내 컴퓨터의 구독으로 답하기"를 켭니다.

## 그 밖의 명령

| 하려는 일 | 명령 |
|---|---|
| 창을 열어 둔 동안만 켜기 | `node flow_local_agent.js --server <서버 주소> --token <내 토큰>` |
| 내 폴더의 글 파일도 답에 쓰기 | 위 명령 끝에 `--folder <폴더 경로>` |
| 지우기 (설치한 것과 보관한 토큰) | `node flow_local_agent.js uninstall` |

## 새 버전 받기

```bash
git pull
```

그 뒤 `install` 명령을 한 번 더 실행합니다. 설치된 것은 복사본이라, 받기만 해서는 바뀌지 않습니다.
서버 주소가 바뀌었을 때도 새 주소로 `install`을 다시 실행합니다.
