use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use std::fmt;

pub const MAX_BYTES: usize = 256 * 1024;
const MAX_INTEGER: u64 = 9_007_199_254_740_991;

pub fn parse(input: &[u8]) -> Result<Value, &'static str> {
    if input.len() > MAX_BYTES {
        return Err("MANIFEST_TOO_LARGE");
    }
    parse_strict(input).map_err(|_| "INVALID_JSON")
}

/// Parses without a size limit; callers enforce their own limit first.
pub fn parse_strict(input: &[u8]) -> Result<Value, serde_json::Error> {
    serde_json::from_slice::<Strict>(input).map(|value| value.0)
}

struct Strict(Value);

impl<'de> Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(StrictVisitor).map(Self)
    }
}

struct StrictVisitor;

impl<'de> Visitor<'de> for StrictVisitor {
    type Value = Value;
    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("bounded JSON without duplicate object members")
    }
    fn visit_bool<E: de::Error>(self, value: bool) -> Result<Value, E> {
        Ok(Value::Bool(value))
    }
    fn visit_unit<E: de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_str<E: de::Error>(self, value: &str) -> Result<Value, E> {
        Ok(Value::String(value.to_owned()))
    }
    fn visit_u64<E: de::Error>(self, value: u64) -> Result<Value, E> {
        if value > MAX_INTEGER {
            return Err(E::custom("integer outside interoperable range"));
        }
        Ok(Value::Number(value.into()))
    }
    fn visit_i64<E: de::Error>(self, value: i64) -> Result<Value, E> {
        if value.unsigned_abs() > MAX_INTEGER {
            return Err(E::custom("integer outside interoperable range"));
        }
        Ok(Value::Number(value.into()))
    }
    fn visit_f64<E: de::Error>(self, value: f64) -> Result<Value, E> {
        if !value.is_finite() || value.abs() > MAX_INTEGER as f64 {
            return Err(E::custom("number outside interoperable range"));
        }
        Number::from_f64(value).map(Value::Number).ok_or_else(|| E::custom("invalid number"))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut access: A) -> Result<Value, A::Error> {
        let mut values = Vec::new();
        while let Some(Strict(value)) = access.next_element()? {
            values.push(value);
        }
        Ok(Value::Array(values))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Value, A::Error> {
        let mut values = Map::new();
        while let Some((key, Strict(value))) = access.next_entry()? {
            if values.insert(key, value).is_some() {
                return Err(de::Error::custom("duplicate JSON object member"));
            }
        }
        Ok(Value::Object(values))
    }
}
