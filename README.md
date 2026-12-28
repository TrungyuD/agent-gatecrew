# Gatecrew

Plugin cho Claude Code, đưa một đầu việc đi từ brainstorm tới pull request. Leader điều phối, các agent nhắn trực tiếp cho nhau, và các gate quan trọng do Codex hoặc Antigravity (`agy`) review.

Lệnh `gatecrew` giữ trạng thái trên file và chỉ cho qua bước khi có bằng chứng. Vì vậy đóng session rồi mở lại vẫn tiếp tục đúng bước.

## Cài đặt

Cần có Node 20 trở lên, `git`, `codex`, `agy`, và `gh` nếu dùng GitHub.

1. Bật Agent Teams trong `~/.claude/settings.json`, nếu không các agent có thể không nhắn được cho nhau:
   ```json
   { "env": { "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS": "1" } }
   ```
2. Trong Claude Code, thêm marketplace local rồi cài:
   ```
   /plugin marketplace add /duong-dan/agent-gatecrew
   /plugin install gatecrew@gatecrew-local
   ```
   Để thử một phiên mà không cài: `claude --plugin-dir /duong-dan/agent-gatecrew`.
3. Mở dự án cần làm và chạy `/gatecrew:init`.

## Dùng hằng ngày

| Lệnh | Việc |
|---|---|
| `/gatecrew:run <yêu cầu>` | Bắt đầu một việc mới |
| `/gatecrew:run --issue 12` | Bắt đầu từ GitHub issue |
| `/gatecrew:status` | Xem tiến độ và đường dẫn dashboard |
| `/gatecrew:resume [id]` | Làm tiếp sau khi đóng session |
| `/gatecrew:share` | Đẩy dashboard lên link artifact duy nhất của dự án |

## Quy trình

Brainstorm → Plan → Gate plan → **Bạn duyệt** → Code → Test → Gate code ⇄ Sửa lỗi → QA → Gate cuối → **Bạn duyệt push/PR** → Xong.

- Bị từ chối 3 lần liên tiếp thì dừng lại hỏi bạn.
- Sửa plan sau khi duyệt thì lần duyệt cũ hết hiệu lực. Có commit mới thì test và review cũ cũng vậy.
- Merge và deploy luôn là việc của bạn.

## Reviewer

| Gate | Mặc định |
|---|---|
| Plan, code rủi ro cao, gate cuối | Codex `gpt-6.3-astra` |
| Code thường, test giao diện | Carbon High qua `agy` |
| Codex hết quota ở gate plan hoặc code | Opus 5.5 High qua `agy`, chỉ là duyệt tạm |

Gate cuối không nhận duyệt tạm: Codex hết quota thì việc dừng ở đó chờ. Đổi reviewer, model và thời gian chờ trong `.gatecrew/config.json`.

Kết quả chỉ được nhận khi CLI thoát mã 0, report không rỗng và dòng đầu đúng là `APPROVE` hoặc `REJECT`. Reviewer chạy trên một bản checkout tạm và bị loại kết quả nếu sửa hoặc thêm file trong đó (trừ file mà git bỏ qua). Codex có sandbox chỉ đọc; `agy` thì không, nên về lý thuyết nó vẫn ghi được ra ngoài bản checkout tạm.

## Test và E2E

- `gatecrew test` tự chạy bộ test và đọc mã thoát. Hết giờ là không đạt.
- Bật E2E: `gatecrew init --e2e 'npx playwright test --reporter=junit --output="$E2E_OUT/artifacts"'`. Dùng được mọi công cụ ghi JUnit XML vào `$E2E_JUNIT`.
- Trong plan, `- AC1 [e2e]: ...` là hành vi mới, `- AC2 [e2e-keep]: ...` là hành vi cũ phải giữ. Mỗi kịch bản ghi mã tiêu chí trong tên: `[AC1] khách thanh toán được`.
- `gatecrew e2e` tự chạy kịch bản trên code mới rồi trên code cũ, và tự kết luận: mọi tiêu chí phải đạt, kịch bản `[e2e]` phải thất bại trên code cũ. Kịch bản `[e2e-keep]` phải đạt ở cả hai bên; nếu không thì có thể app cũ chưa chạy được, và lần chạy đó không có kết quả.
- Trên code cũ, mỗi kịch bản mới phải đợi hết giờ mới báo thất bại. Đặt `e2e.oldCommand` trong `config.json` (cùng lệnh, thêm `--timeout=10000`) để lượt này nhanh hơn.
- Bảng kết quả, ảnh và trace nằm trong `.gatecrew/items/<id>/e2e/`; dashboard có link mở ảnh.
- QA tự khám phá giao diện bằng `agent-browser` nếu máy có, không thì bằng Playwright. Nó mở phiên trình duyệt riêng, không dùng Chrome của bạn. Lỗi tìm được theo cách này phải được viết lại thành kịch bản; kết quả khám phá không tự nó cho qua gate.
- QA phải cố ý làm hỏng code trong bản nháp và ghi lại test nào bắt được. Các mục bạn luôn muốn kiểm thì ghi vào `.gatecrew/qa-checklist.md`. Tool chỉ kiểm được rằng QA có ghi dòng này, không chứng minh được QA đã làm thật.

## Dùng với AgentKit

Agent của plugin là khung: file phải ghi, quyền được làm, cách nhắn nhau. Cách làm lấy từ skill ak nếu máy có cài: planner `ak-plan`, researcher `ak-research`, coder `ak-cook`, tester `ak-test` và `ak-web-testing`, debugger `ak-debug`, reviewer `ak-code-review`, qa `ak-scenario` và `ak-agent-browser`. Không có ak thì plugin vẫn chạy. Đổi skill cho từng vai trò ở mục `skills` trong `.gatecrew/config.json`; `gatecrew doctor` cho biết skill nào đang có. Khi hai bên khác nhau, luật của Gatecrew được ưu tiên.

## Dữ liệu và giới hạn

- Mọi thứ nằm trong `.gatecrew/` của dự án và không vào git. Dashboard là `.gatecrew/dashboard.html`, chỉ để xem.
- Khi review, nội dung code và plan được gửi tới nhà cung cấp của reviewer (OpenAI cho Codex, Google cho `agy`).
- Trang chia sẻ không có tin nhắn của agent hay nội dung review. Đường dẫn trong tiêu đề được lọc theo khả năng, nên hãy xem trước khi đăng. Trang có tên dự án, tiêu đề các việc, kết quả gate và test, tên model và link PR.
- Hook chặn `git push`, `gh pr create`, `gh pr merge` và việc agent tự duyệt khi có việc đang mở. Đây là rào chống nhầm, không phải lớp bảo mật: agent cố tình vẫn có thể lách.
- Nếu hộp câu hỏi không dùng được, leader đưa bạn lệnh `gatecrew approve <id> <loại> <mã>` để tự gõ sau dấu `!`. Mã gắn với đúng nội dung bạn vừa xem; nội dung đổi thì mã hết hiệu lực. Lịch sử ghi rõ là duyệt bằng câu hỏi hay bằng lệnh.
- Việc chưa xong sẽ tiếp tục chặn agent push. Để bỏ một việc, bảo leader chạy `gatecrew ask <id> drop`.

## Phát triển

`npm test` chạy test; `claude plugin validate --strict .` kiểm tra plugin.
