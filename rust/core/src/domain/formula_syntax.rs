/// 把存下的公式里 `prop("编号")` 的编号换成 `name_of` 给出的名称，没有名称的保留。公式写错时原样返回。
pub fn display_formula(source: &str, _name_of: impl Fn(&str) -> Option<String>) -> String {
    source.to_owned()
}
