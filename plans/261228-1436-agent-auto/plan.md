# Agent Auto: plugin Claude Code từ brainstorm tới PR

**Kết quả:** leader điều phối, agent nhắn trực tiếp cho nhau, gate khó do Codex/agy review, trạng thái nằm trên file.
**Không làm:** dashboard cần server, duyệt gate trên dashboard, tự merge/deploy, viết lại skill `ak-*`.

## Kiến trúc
- Plugin đặt tại thư mục gốc của repo này; script Node không cần thư viện ngoài.
- Mỗi việc có thư mục `.agent-auto/items/<id>/` trong dự án đích: trạng thái, plan, tin nhắn, report. Chỉ script `aa` được chuyển bước.
- Agent Teams là kênh nhắn tin. Teams cần session tương tác và biến môi trường; plugin chỉ kiểm tra và hướng dẫn, bạn tự bật.
- Teammate không chắc sống lại sau khi đóng session, nên leader dựng lại chúng từ file.
- Agent: planner, researcher, coder, tester, debugger, reviewer, QA. Leader là session chính.
- Agent nhắn thẳng để hỏi, bàn giao, phản biện. Đổi phạm vi, chuyển bước và đóng finding phải qua leader.
- Dashboard là file local `.agent-auto/dashboard.html`, chỉ để xem, script tự sinh lại sau mỗi lần đổi trạng thái.
- Artifact là tuỳ chọn, mặc định tắt. Mỗi dự án có đúng một link: lần đầu tạo và lưu mã vào `.agent-auto/`, các lần sau luôn cập nhật link đó. Link hỏng hoặc mất quyền thì dừng và hỏi bạn, không tự tạo link mới.

## Các phase
1. **Thử nghiệm rủi ro.** Hai teammate nhắn nhau; đóng/mở lại session; hook có bắt được `SendMessage`, `AskUserQuestion` và lệnh push không; Codex và agy review một diff có lỗi cài sẵn. Nếu nhắn trực tiếp không ổn định, leader chuyển tiếp tin; tôi báo bạn trước khi làm tiếp.
2. **State machine.** Các lệnh tạo việc, xem trạng thái, chuyển bước, chạy tiếp. Từ chối chuyển bước khi thiếu bằng chứng; sinh dashboard local (việc đang chạy, bước, gate, số vòng fix, tin nhắn, việc chờ bạn); có unit test.
3. **Cầu nối review.** Script gọi Codex/agy, có timeout. Chỉ nhận khi mã thoát thật bằng 0, report không rỗng, dòng đầu là `APPROVE` hoặc `REJECT`. agy chạy trong worktree tạm và bị kiểm tra có sửa file không.
4. **Agent, skill và hook.** Lệnh `/agent-auto:run`, `status`, `resume`, `init`; luật nhắn tin; hook ghi tin nhắn, ghi câu trả lời duyệt của bạn, chặn push/PR khi chưa duyệt. Hook là rào chống nhầm, không phải lớp bảo mật tuyệt đối.
5. **Chạy trọn một việc local** trên repo mẫu có lỗi cài sẵn, gồm ngắt giữa chừng rồi chạy tiếp.
6. **GitHub:** nhận issue, push và mở PR sau khi bạn duyệt. **Artifact:** lệnh `/agent-auto:share` đẩy dashboard lên link duy nhất, chỉ khi bạn gọi và đã xem trước nội dung. Kèm README hướng dẫn cài và dùng.

## Luật gate
- Plan, luồng tiền, migration, deploy/rollback, gate cuối: Codex `gpt-6.3-astra`. Việc dễ và test giao diện: Carbon High.
- Codex hết credit: Opus 5.5 High duyệt tạm, và gate cuối vẫn chờ Codex. Model đổi được trong file cấu hình.
- Tiêu chí REJECT chốt trong plan. Leader kiểm chứng finding; coder cũ sửa; tối đa 3 vòng rồi hỏi bạn.
- Dừng hỏi bạn khi: duyệt plan, push/PR, merge/deploy, hoặc gate bế tắc.
- Mặc định mỗi lúc một bộ test nặng, chạy qua `ak host gate`.

## Nghiệm thu
- Việc mẫu đi hết quy trình; có tin nhắn trực tiếp được ghi lại; lỗi cài sẵn bị bắt, sửa và review lại.
- Report rỗng, sai định dạng hoặc mã thoát khác 0 đều không qua gate; push khi chưa duyệt bị chặn.
- Đóng session rồi mở lại, việc tiếp tục đúng bước; `claude plugin validate --strict` đạt.
- Dashboard local khớp trạng thái sau mỗi bước; share hai lần, kể cả từ session khác, vẫn ra cùng một link.

## Cần bạn cho phép khi bắt đầu
- Tạo git repo trong `agent-auto`, dùng quota Codex/agy cho review thử. Phase 6 cần một repo GitHub thử nghiệm do bạn chỉ định.
