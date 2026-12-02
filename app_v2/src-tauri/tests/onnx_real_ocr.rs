// Real-model integration test for the Rust-native ONNX OCR engine.
// Requires the PP-OCRv6 Small models under CATWALK_OCR_MODELS_DIR or src-tauri/models/ and runs the full
// det -> cls -> rec pipeline against a synthetic BMP. Marked #[ignore] so
// normal `cargo test` runs skip it; run explicitly with:
//
//   cargo test --test onnx_real_ocr -- --ignored --nocapture

#[test]
#[ignore = "requires PP-OCRv6 Small onnx models on disk"]
fn onnx_engine_recognizes_synthetic_bmp() {
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("models");
    if std::env::var_os("CATWALK_OCR_MODELS_DIR").is_none() {
        std::env::set_var("CATWALK_OCR_MODELS_DIR", &fixtures);
    }
    assert!(app_v2_lib::onnx_ocr::resolve_models_dir_for_version("v6").is_some(),
        "set CATWALK_OCR_MODELS_DIR to the directory containing the v6 Small models");
    app_v2_lib::onnx_ocr::set_active_version("v6");

    let bmp = std::fs::read(fixtures.join("test_image.bmp")).expect("test bitmap");
    let engine = app_v2_lib::onnx_ocr::OnnxOcrEngine::new();
    assert!(engine.ensure_loaded().is_ok(), "engine must load with models present");

    let res = engine.recognize_bmp(&bmp).expect("pipeline must run");
    let texts: Vec<String> = res.blocks.iter().map(|b| b.text.clone()).collect();
    let joined = texts.join(" ");
    assert!(
        joined.contains("Roughness") || joined.contains("roughness"),
        "expected Roughness line, got: {}", joined
    );
}
