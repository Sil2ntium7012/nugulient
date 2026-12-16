// 설치 파일을 만들기 직전에(npm run dist:win) 실행돼요.
// 앱 아이콘은 이제 저장소에 있는 build/icon.png (너굴마을 로고 + 나무 간판 테두리, scripts/icon-design.py 로 그림)를 그대로 써요.
// 게임 안 서버 아이콘(로고만)과 구분하려고 사이트 로고를 받아 덮어쓰지 않아요.
const fs = require("fs");
const path = require("path");
const OUT = path.join(__dirname, "..", "build", "icon.png");
if (!fs.existsSync(OUT)) {
  console.error("[아이콘] build/icon.png 가 없습니다. scripts/icon-design.py 로 다시 만들어 주십시오.");
  process.exit(1);
}
console.log("[아이콘] build/icon.png 를 씁니다");
