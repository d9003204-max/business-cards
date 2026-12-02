# 手機內建辨識模型（PaddleOCR PP-OCRv5 mobile）

| 檔案 | 用途 | 大小 |
| --- | --- | --- |
| `ppocrv5-mobile-det.ort` | 文字偵測（找出名片上每一段文字的位置） | 4.9 MB |
| `ppocrv5-mobile-rec-int8.onnx` | 文字辨識（18,383 字，含繁體中文、英文、數字） | 9.2 MB |
| `ppocrv5-dict.txt` | 辨識字典 | 74 KB |

## 來源與授權
- 模型為 [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) 的 **PP-OCRv5 mobile**，授權為 **Apache License 2.0**（全文見 [`LICENSE`](./LICENSE)）。
- ONNX／ORT 格式與字典取自 npm 套件 `pdfmarkdown-ppocrv5-models@1.0.0`（Apache-2.0，轉換自 PT-Perkasa-Pilar-Utama/ppu-paddle-ocr-models）。
- `ppocrv5-mobile-rec-int8.onnx` 為修改版本：以 onnxruntime 的動態量化（`quantize_dynamic`，僅 MatMul/Gemm 權重轉 int8，opset 升為 11）將辨識模型由 16.6 MB 縮小為 9.2 MB。在 40 張測試名片上，辨識結果與原始模型完全相同。
- `ppocrv5-mobile-det.ort` 與 `ppocrv5-dict.txt` 未修改。
