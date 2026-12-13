# Antigravity Quota Pool Monitor

Hướng dẫn cài đặt **Windows Push Agent** trên máy mới để đồng bộ quota `agy` (`0` token) tự động mỗi 5 phút lên Home Server, chạy ngầm hoàn toàn không nháy cửa sổ qua `agent\run-hidden.exe`.

---

## 1. Yêu cầu trước khi cài

- **Windows 10/11** với PowerShell và .NET Framework mặc định của Windows (`csc.exe`, có sẵn).
- **Node.js 24+** (`node -v`).
- **`agy` CLI** đã cài và đăng nhập tài khoản Google (`agy -p "/usage" --output-format json`).
- Đã kết nối mạng nội bộ (Tailscale / VPN) tới Home Server. Kiểm tra nhanh bằng PowerShell:
  ```powershell
  Invoke-RestMethod http://<server-ip>:4789/health
  ```
  *(Kết quả `ok : True` là thông mạng.)*

---

## 2. Cài đặt trên máy Windows mới

1. Clone repo về máy:
   ```powershell
   git clone https://github.com/rhy911/agy-quota-monitor.git
   cd agy-quota-monitor
   ```
2. Tạo file cấu hình `agent\.env`:
   ```powershell
   Copy-Item .\agent\.env.example .\agent\.env
   ```
   Mở `agent\.env` và điền:
   - `SERVER_URL`: địa chỉ Home Server (vd `http://<server-ip>:4789` hoặc domain Tailscale/VPN).
   - `API_KEY`: khóa bí mật khớp với `INGEST_API_KEY` đang cấu hình trên server.
   - `DEVICE_NAME` *(tuỳ chọn)*: tên hiển thị của máy trên Dashboard & Telegram (mặc định lấy tên máy Windows `hostname`; nên đặt rõ như `Laptop`, `PC-CongTy` khi dùng nhiều máy).
   - `AGY_BIN` *(tuỳ chọn)*: chỉ cần đặt nếu `agy` không nằm trong `PATH`.
3. Test đẩy dữ liệu lần đầu:
   ```powershell
   node .\agent\push-agent.mjs
   ```
   *(hoặc nhấp đúp `agent\push-now.bat`)*. Lần đầu trên máy mới sẽ trả về `OK (pending)` — mở Dashboard hoặc `/pending` trên Telegram để gắn máy này với tài khoản đang đăng nhập (hoặc tạo tài khoản mới).
4. Cài chạy ngầm tự động mỗi 5 phút & tự khởi động khi đăng nhập Windows — mở **PowerShell (Run as Administrator)** và chạy:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\agent\install-agent.ps1
   ```
   Script sẽ tự biên dịch launcher GUI `agent\run-hidden.exe` (`CreateNoWindow`, không nháy cửa sổ), đăng ký Scheduled Task `AgyQuotaPushAgent` và chạy đồng bộ ngay lập tức.
5. Kiểm tra task hoạt động (đợi ~10 giây):
   ```powershell
   Get-ScheduledTaskInfo -TaskName AgyQuotaPushAgent | Select-Object LastRunTime, LastTaskResult, NextRunTime
   ```
   `LastTaskResult` bằng **`0`** là thành công.

---

## 3. Sử dụng hàng ngày & Multi-device

- **Nhiều máy chạy song song:** Mỗi máy tự quản lý tài khoản đang active riêng trong thanh **Thiết bị (Devices)** trên Dashboard; hai máy có thể tạm dùng chung 1 tài khoản mà không báo bất thường.
- **Đổi tài khoản Google trên máy:**
  - Nếu tài khoản mới đã có chu kỳ `reset_time` hoạt động trong pool, hệ thống tự nhận diện và chuyển âm thầm (không gửi cảnh báo làm phiền).
  - Nếu tài khoản mới chưa kích hoạt (100%) hoặc chưa có trong pool, chạy `agent\push-now.bat` để đẩy ngay rồi chọn/tạo tài khoản 1 chạm trên Dashboard hoặc Telegram (`/pending`).
- **Cập nhật agent trên máy này:** Chạy `git pull`, sau đó chạy lại `install-agent.ps1` bằng **PowerShell (Run as Administrator)** nếu script cài đặt có thay đổi.
- **Gỡ task chạy ngầm:** Chạy bằng **PowerShell (Run as Administrator)**:
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\agent\uninstall-agent.ps1
  ```

---

## 4. Lệnh Telegram Bot & nút bấm nhanh

- `/status` (hoặc `/usage [tên]`): Xem `%` quota, tốc độ đốt và thời điểm đồng bộ cuối (kèm danh sách thiết bị khi có > 1 máy).
- `/reset`: Lịch reset và đếm ngược của toàn bộ tài khoản.
- `/bonusreset [all|gemini|claude|5h|weekly]`: Đánh dấu quà tặng reset cho cả pool (có nút Hoàn tác 1 chạm).
- `/alerts [on|off|all|inactive]`: Bật/tắt cảnh báo và chọn phạm vi báo reset (reset 5h chỉ báo khi trước reset `< 90%`).
- `/pending`: Xem và gán snapshot chờ duyệt trực tiếp bằng nút bấm.
- `/help`: Hiển thị hướng dẫn lệnh.

---

## 5. Xử lý sự cố nhanh

- **Không kết nối được server / timeout:** Kiểm tra Tailscale/VPN đã bật chưa và thử `Invoke-RestMethod http://<server-ip>:4789/health`.
- **Lỗi `ERROR running agy CLI`:** Chạy `where.exe agy` để kiểm tra `agy` có trong `PATH` không; nếu không, điền đường dẫn tuyệt đối vào `AGY_BIN` trong `agent\.env` (vd `C:\Users\<user>\AppData\Local\agy\bin\agy.exe`).
- **Lỗi `Access is denied` khi chạy `install-agent.ps1` / `uninstall-agent.ps1`:** Mở PowerShell bằng quyền **Run as Administrator** rồi chạy lại.
- **`LastTaskResult` khác `0` hoặc quá lâu không cập nhật:** Chạy tay `node .\agent\push-agent.mjs` để xem thông báo lỗi chi tiết (thường do sai `API_KEY`, chưa đăng nhập `agy`, hoặc mất kết nối server).
