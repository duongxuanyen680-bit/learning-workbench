//! 窗口的位置和大小：`window-state.json` 的读写，以及按现有屏幕挑一个看得见的位置。

use std::path::Path;

use serde::Serialize;
use workbench_core::Result;
use workbench_core::js::{self, Value};
use workbench_core::runtime::workspace_files::replace_file;

const WINDOW_STATE_FILE: &str = "window-state.json";
const MIN_WIDTH: f64 = 400.0;
const MIN_HEIGHT: f64 = 320.0;
const MIN_VISIBLE_X: f64 = 80.0;
const MIN_VISIBLE_Y: f64 = 60.0;

/// 字段次序就是写进文件的次序。
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct WindowState {
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
    /// 没有时由系统决定放在哪里。
    #[serde(flatten)]
    pub position: Option<Position>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Position {
    pub x: f64,
    pub y: f64,
}

/// 一块屏幕上能放窗口的区域。
#[derive(Debug, Clone, Copy)]
pub struct WorkArea {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl WorkArea {
    /// 露出的部分够大，而且标题栏点得到。
    fn shows(&self, at: Position, width: f64, height: f64) -> bool {
        let overlap_x = (at.x + width).min(self.x + self.width) - at.x.max(self.x);
        let overlap_y = (at.y + height).min(self.y + self.height) - at.y.max(self.y);
        let title_bar = at.y >= self.y - 40.0 && at.y <= self.y + self.height - 40.0;
        overlap_x >= MIN_VISIBLE_X && overlap_y >= MIN_VISIBLE_Y && title_bar
    }
}

fn round(position: Position) -> Position {
    Position { x: js::math_round(position.x), y: js::math_round(position.y) }
}

fn parse(text: &str) -> Option<WindowState> {
    let stored = js::parse_json(text)?;
    let number = |key| stored.get(key).and_then(Value::as_f64).filter(|n| n.is_finite());
    let width = js::math_round(number("width")?);
    let height = js::math_round(number("height")?);
    if width < MIN_WIDTH || height < MIN_HEIGHT {
        return None;
    }
    let position = number("x").zip(number("y")).map(|(x, y)| round(Position { x, y }));
    Some(WindowState { width, height, maximized: stored.get("maximized").and_then(Value::as_bool) == Some(true), position })
}

/// 没有记录或记录不对时为 None。
pub fn read_window_state(user_data_dir: &Path) -> Option<WindowState> {
    parse(&String::from_utf8_lossy(&std::fs::read(user_data_dir.join(WINDOW_STATE_FILE)).ok()?))
}

pub fn write_window_state(user_data_dir: &Path, state: &WindowState) -> Result<()> {
    let stored = WindowState {
        width: js::math_round(state.width).max(MIN_WIDTH),
        height: js::math_round(state.height).max(MIN_HEIGHT),
        maximized: state.maximized,
        position: state.position.filter(|at| at.x.is_finite() && at.y.is_finite()).map(round),
    };
    std::fs::create_dir_all(user_data_dir)?;
    replace_file(&user_data_dir.join(WINDOW_STATE_FILE), format!("{}\n", js::to_json_pretty(&stored)).as_bytes())
}

/// 要打开的大小和位置。原来那块屏幕不在时不带位置，大小收进第一块屏幕。
pub fn sanitize_window_bounds(state: Option<WindowState>, areas: &[WorkArea]) -> WindowState {
    let Some(state) = state else {
        return WindowState { width: 1280.0, height: 800.0, maximized: false, position: None };
    };
    let width = js::math_round(state.width).max(MIN_WIDTH);
    let height = js::math_round(state.height).max(MIN_HEIGHT);
    let found = state.position.map(round).and_then(|at| Some((areas.iter().find(|area| area.shows(at, width, height))?, at)));
    let (area, position) = match (found, areas.first()) {
        (Some((area, at)), _) => (area, Some(at)),
        (None, Some(primary)) => (primary, None),
        (None, None) => return WindowState { width, height, maximized: state.maximized, position: None },
    };
    WindowState {
        width: width.min(area.width.max(MIN_WIDTH)),
        height: height.min(area.height.max(MIN_HEIGHT)),
        maximized: state.maximized,
        position,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cases() -> Value {
        js::parse_json(include_str!("window_state_cases.json")).unwrap()
    }

    fn list<'a>(value: &'a Value, key: &str) -> &'a [Value] {
        value.get(key).and_then(Value::as_array).unwrap()
    }

    fn number(value: &Value, key: &str) -> f64 {
        value.get(key).and_then(Value::as_f64).unwrap()
    }

    #[test]
    fn stored_files_read_and_write_back_unchanged() {
        for case in list(&cases(), "files") {
            let stored = case.get("stored").and_then(Value::as_str).unwrap();
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join(WINDOW_STATE_FILE), stored).unwrap();
            let read = read_window_state(dir.path());
            let want = case.get("read").and_then(Value::as_str).unwrap();
            match read {
                None => assert_eq!(want, "null", "{stored}"),
                Some(state) => {
                    write_window_state(dir.path(), &state).unwrap();
                    assert_eq!(std::fs::read_to_string(dir.path().join(WINDOW_STATE_FILE)).unwrap(), want, "{stored}");
                }
            }
        }
    }

    #[test]
    fn chooses_the_same_bounds() {
        let cases = cases();
        for case in list(&cases, "bounds").iter().chain(list(&cases, "screens")) {
            let state = case.get("state").and_then(|state| parse(&js::to_json(state)));
            let areas: Vec<WorkArea> = list(case, "areas")
                .iter()
                .map(|a| WorkArea { x: number(a, "x"), y: number(a, "y"), width: number(a, "width"), height: number(a, "height") })
                .collect();
            let got = sanitize_window_bounds(state, &areas);
            let want = case.get("result").unwrap();
            let position = want.get("x").map(|_| Position { x: number(want, "x"), y: number(want, "y") });
            let maximized = want.get("maximized").and_then(Value::as_bool).unwrap();
            let want = WindowState { width: number(want, "width"), height: number(want, "height"), maximized, position };
            assert_eq!(got, want, "{case:?}");
        }
    }

    #[test]
    fn a_window_keeps_its_position_only_while_some_screen_shows_it() {
        let state = WindowState { width: 2400.0, height: 1500.0, maximized: false, position: Some(Position { x: 4000.0, y: 200.0 }) };
        let primary = WorkArea { x: 0.0, y: 0.0, width: 1920.0, height: 1040.0 };
        let alone = sanitize_window_bounds(Some(state), &[primary]);
        assert_eq!(alone, WindowState { width: 1920.0, height: 1040.0, position: None, ..state }, "原屏幕不在时收进主屏、不带位置");
        let second = WorkArea { x: 1920.0, y: 0.0, width: 2560.0, height: 1440.0 };
        let both = sanitize_window_bounds(Some(state), &[primary, second]);
        assert_eq!(both, WindowState { height: 1440.0, ..state }, "第二块屏幕看得见时位置不变");
    }
}
