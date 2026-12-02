# 名片夾

名片資料查詢 App（PWA），可在 iPhone Safari「加入主畫面」安裝成 App。

## 功能
- **拍名片自動辨識**：用 Tesseract.js（繁中＋英文）在手機上辨識，自動填入姓名、職稱、公司、手機、電話、傳真、Email、網站、LINE、地址
- **快速查詢**：同時搜尋所有欄位，可只輸入電話後幾碼；標籤篩選；依最近新增／姓名（筆劃）／公司排序
- **一鍵聯絡**：撥打、簡訊、Email、地址開地圖、存入 iPhone 聯絡人（.vcf）
- **資料只存在手機**（IndexedDB），可匯出／匯入 JSON 備份（含照片）
- 第一次辨識需連網下載模型（約 10 MB），之後可離線使用

## 結構
- `index.html`：App 主程式
- `manifest.webmanifest`、`sw.js`、`icons/`：PWA 設定、離線快取與圖示

## 安裝到 iPhone
1. 用 Safari 開啟網址
2. 點「分享」→「加入主畫面」
