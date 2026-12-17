# UNO Q LED 自動光學檢測系統

**如果在 15 顆 LED 中隨機關掉 5 顆，攝影機能指出是哪 5 顆嗎？**

這是東華大學「AIoT 智慧裝置實作」的期末專題。從[第 13 週單顆 LED 測頻實驗](https://cwstedctw.github.io/ndhu-ted-course-hub/weekly/11501-aiot/w13/student.html)出發，本專題讓 Arduino UNO Q 控制 8 × 13 點矩陣，讓電腦透過攝影機獨立找出暗點，最後才比對兩份 LED 編號。V26 也能測試四顆板載 RGB 指示燈。

**[下載 V26 的 App Lab 匯入檔](downloads/Matrix_AOI_V26_RGB_Halo.zip?raw=true)**　｜　[快速開始](#快速開始)　｜　[演算法與測試紀錄](docs/verification.md)

| 全亮定位 | 中央 B2 區熄滅 |
| :---: | :---: |
| <img src="docs/matrix-lit.png" width="340" alt="全亮的八列十三欄矩陣"> | <img src="docs/matrix-b2.png" width="340" alt="黃色框標出變暗的 B2 區"> |

上圖擷取自開發期間的 V13 實機錄影，展示矩形區塊的切換方式。公開程式與匯入檔採用 V26。

## 快速開始

準備 Arduino UNO Q、Arduino App Lab、可執行 Chrome 的電腦，以及電腦內建鏡頭或 USB UVC 攝影機。**攝影機接在電腦端。** 開發環境使用 App Lab 0.10.0。執行 App 不需另裝 OpenCV 或 Node.js。

### 1. 在 Arduino App Lab 匯入

1. 連上 UNO Q，停止其他正在控制板子或占用 7000 埠的 App。
2. 在 Apps / My Apps 中選擇匯入 App，選取 [Matrix_AOI_V26_RGB_Halo.zip](downloads/Matrix_AOI_V26_RGB_Halo.zip?raw=true)。請使用這個檔案，GitHub 的 Download ZIP 包含整個專案庫。
3. 開啟 `Matrix_AOI_V26_RGB_Halo`，按 **Run**。等 Sketch 與 Python 啟動完成。

### 2. 在 Ubuntu 電腦終端機建立連線

以下使用 UNO Q 的 USB 網路位址。若板子的位址不同，請換成實際 IP。保留此終端機，UNO Q 端無須另外執行指令。

```bash
ssh -N -o ExitOnForwardFailure=yes -L 7000:127.0.0.1:7000 arduino@192.168.7.2
```

### 3. 在電腦的 Chrome 開始檢測

1. 開啟 [http://localhost:7000](http://localhost:7000)，按 **開啟攝影機** 並允許使用。
2. 整張板子入鏡，保留矩陣四角及 USB-C 附近的綠色電源燈。若無法自動辨向，依 USB-C 位置選擇板子方向。
3. 等待「可檢測」。展開 **區內暗點模擬**，選 A1、0 顆並按 **開始檢測**。正常情況下會看到 15 亮、0 暗。
4. 改選 **5 顆** 再測一次。對照「模擬熄滅」和「相機判暗」兩份清單。即使暗點數量相同，只要位置不同，仍應判為 FAIL。

## 可以測什麼？

| 網頁功能 | 操作與判讀 |
| --- | --- |
| 矩形區塊亮暗檢測 | A1 到 C3 依序熄滅、重亮。檢查每一區的整體反應，涵蓋 104 個位置。 |
| 區內暗點模擬 | 選一區並指定 0、4 或 5 顆暗點。逐顆核對編號，列出漏檢和誤報。 |
| 整區熄不掉 | 在九區測試中故意讓指定區保持全亮。影像證據充足時，該區應顯示 FAIL。 |
| RGB 校正與檢測 | 依序定位四顆燈，檢查紅、綠、藍與熄滅，可下載 RGB CSV。 |
| 板載光學全檢 | 執行九區與 RGB 測試，最後由使用者目視確認綠色電源燈。 |

**PASS** 表示影像符合該項測試的預期。**FAIL** 表示觀測與預期不符，仍需排查拍攝條件與硬體。**SKIP** 表示定位、曝光或控制狀態不足以判讀，請看畫面提示再測。模擬暗點由程式控制，沒有損壞實體 LED。

## 系統架構

| 執行位置 | 工作 | 原始碼 |
| --- | --- | --- |
| 電腦 Chrome | 取得相機影像、Canvas 取樣、Web Worker 判讀與顯示結果 | [介面](assets/index.html)、[操作流程](assets/aoi.js)、[影像演算法](assets/vision.js) |
| UNO Q Linux MPU | Python WebUI 接收設定、產生圖案、透過 Bridge 發送指令，控制 RGB 1 和 2 | [main.py](python/main.py) |
| UNO Q STM32 MCU | C++ 將四個 26 位元整數還原為 104 個亮暗值，驅動矩陣及 RGB 3 和 4 | [sketch.ino](sketch/sketch.ino) |

影像在瀏覽器內處理。區內判讀函式只取得三段影像量測與整個受測區的位置，模擬的暗點編號和顆數留到比對階段。詳細流程與測試方法見[驗證說明](docs/verification.md)。

## 實測與限制

一次 A1 實機測試中，相機找到了全部 5 顆模擬暗點，沒有誤報。另一次九區測試中，9 區均完成亮暗切換。這是兩次不同的開發紀錄，不能推論 104 顆在所有拍攝條件下都正常。

- LED 光暈重疊時，整區亮度變化可能掩蓋少量錯誤，需另做區內逐點測試。
- RGB 定位容易受拍攝角度、反光及相鄰燈干擾。RGB 2 若由系統管理，程式會跳過該燈。
- 相機失焦、自動曝光或移動太快，都可能降低判讀穩定性。V26 網頁不提供閃爍頻率量測。
- 本專題使用傳統電腦視覺。驗證範圍限於可見的光學反應，未驗證整板電氣功能。

## 常見問題

| 現象 | 處理方式 |
| --- | --- |
| 無法連線 | 確認 App Lab 已 Run，SSH 終端機仍開啟，且只有一份 App 使用 7000。 |
| 找不到格線 | 讓四邊完整入鏡，調整距離直到對焦清楚。光點連成一片時降低矩陣亮度或相機曝光。 |
| 閒置後 RGB 圓圈偏移 | 先下載現有 CSV，再按「重新自動定位」。仍異常時重新開啟攝影機，確認整張板子入鏡。 |
| 顯示舊版頁面 | 在 Chrome 按 Ctrl + Shift + R，核對標題為 V26。 |
| 7000 重複宣告 | 保留 [app.yaml](app.yaml) 的 `arduino:web_ui`，它已宣告連接埠。 |

## 開發者測試

在電腦的專案根目錄執行。測試只使用 Node.js 內建模組與 Python 標準函式庫，無須連接 UNO Q。

```bash
node --test tests/*.test.cjs
python3 -m unittest discover -s tests -p 'test_*.py'
```

測試涵蓋合成格線、亮暗辨識、故障複測、RGB 判色及模擬的 Bridge 控制。實機驗收仍需在 App Lab 執行並使用攝影機觀測。
