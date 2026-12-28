# Phase 1: kết quả thử nghiệm rủi ro

**Kết luận:** nhắn trực tiếp giữa agent, review bằng Carbon và review bằng Codex đều dùng được. Còn một điểm chưa kiểm: session Teams tương tác (cần người dùng tin cậy thư mục).

Môi trường: Claude Code 2.1.358, Codex CLI 0.180.0, agy 1.6.4, ngày 28/12/2026. Mỗi phép thử mới chạy một lần, nên chưa nói lên độ ổn định lâu dài.

## Đã kiểm

- **Nhắn trực tiếp:** đạt, với `claude -p` và biến Agent Teams bật. alpha gửi `PING-7` cho beta, beta trả `PONG-7` thẳng cho alpha, lead không chuyển tiếp.
- **Hook ghi tin nhắn:** đạt. `PreToolUse` và `PostToolUse` bắt được `SendMessage`, có người gửi (`agent_id`, `agent_type`), người nhận và nội dung.
- **Hook chặn push:** đạt. Lệnh push của subagent bị chặn bằng mã thoát 2, kèm lý do. Repo thử không có remote, nên không có gì có thể bị đẩy đi.
- **Đóng rồi mở lại phiên (`-p --resume`):** đạt một phần. Lead gọi lại được alpha từ transcript, nhưng alpha lặp lại báo cáo cũ thay vì trả lời câu hỏi mới. Trạng thái phải nằm trên file, không dựa vào trí nhớ của agent.
- **Carbon High:** đạt. Thoát mã 0 sau 251 giây, dòng đầu `REJECT`, tìm đủ 3 lỗi cài sẵn, không sửa file trong worktree. Lần này không sửa file không có nghĩa là agy bị chặn ghi.
- **Codex:** đạt sau khi có lại credit. Thoát mã 0 sau 42 giây, dòng đầu `REJECT`, tìm đủ 3 lỗi cài sẵn, worktree không đổi. Hai lần trước đó hết credit: mã thoát 1, report rỗng; ca này được dùng làm test cho cầu nối.

## Chưa kiểm được

- **Teams tương tác, `AskUserQuestion`, `TeammateIdle`:** Claude Code dừng ở hộp thoại tin cậy thư mục. Đây là quyết định của người dùng nên không tự trả lời.

## Ảnh hưởng tới thiết kế

- Cầu nối phải lưu mã thoát thật của CLI và từ chối report rỗng.
- Hook ghi nhận diện agent bằng `agent_type`; lead không có trường này.
- Timeout review phải tính bằng phút: diff chỉ khoảng 20 dòng đã mất hơn 4 phút.
- `--allowedTools` nên viết dạng `--allowedTools=...`.
