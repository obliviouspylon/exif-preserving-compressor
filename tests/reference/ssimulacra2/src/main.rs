//! Reference SSIMULACRA 2 scores for the JavaScript port.
//!
//! Scores every pair NAME_a.png / NAME_b.png in tests/fixtures/ssimulacra2
//! with the ssimulacra2 crate (default features, as fast-ssim2 users get
//! them) and writes tests/reference/ssimulacra2_reference.json.
//! Inputs are 8-bit sRGB, converted to 0..1 floats by value / 255.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use ssimulacra2::{compute_frame_ssimulacra2, ColorPrimaries, Rgb, TransferCharacteristic};

fn load(path: &Path) -> Rgb {
    let img = image::open(path).expect("readable PNG").to_rgb32f();
    let (w, h) = (img.width() as usize, img.height() as usize);
    let data = img.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect::<Vec<_>>();
    Rgb::new(data, w, h, TransferCharacteristic::SRGB, ColorPrimaries::BT709).expect("valid size")
}

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    // Optional arguments, for experiments: fixture folder and output file.
    let args: Vec<String> = std::env::args().collect();
    let fixtures = args.get(1).map_or_else(|| root.join("tests/fixtures/ssimulacra2"), Into::into);
    let output = args.get(2).map_or_else(|| root.join("tests/reference/ssimulacra2_reference.json"), Into::into);

    let mut names: Vec<String> = fs::read_dir(&fixtures)
        .expect("fixture folder")
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter_map(|n| n.strip_suffix("_a.png").map(str::to_owned))
        .collect();
    names.sort();

    let mut pairs = BTreeMap::new();
    for name in names {
        let a = load(&fixtures.join(format!("{name}_a.png")));
        let b = load(&fixtures.join(format!("{name}_b.png")));
        let entry = match compute_frame_ssimulacra2(a, b) {
            Ok(score) => format!("{{ \"score\": {score:.10} }}"),
            Err(err) => format!("{{ \"error\": \"{err}\" }}"),
        };
        println!("{name}: {entry}");
        pairs.insert(name, entry);
    }

    let body = pairs
        .iter()
        .map(|(k, v)| format!("    \"{k}\": {v}"))
        .collect::<Vec<_>>()
        .join(",\n");
    let json = format!(
        "{{\n  \"generator\": \"ssimulacra2 crate 0.5.1, default features\",\n  \"pairs\": {{\n{body}\n  }}\n}}\n"
    );
    fs::write(&output, json).expect("write reference JSON");
}
