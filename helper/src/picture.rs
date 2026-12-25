//! What the caller saw, kept so an input at a bare point can be checked against it.
//!
//! A point has no accessibility object to validate. Instead the helper keeps the last picture
//! it gave out for each window, takes the same picture again right before the input, and
//! refuses when the pixels around the point are different.

use hush_core::{Image, Platform, Rect, WindowInfo};
use hush_macos::MacPlatform;
use serde_json::Value;

use crate::{Res, err, hush_err};

/// Compared around each point, in window points to every side.
const RADIUS: f64 = 24.0;
/// Half the height of the strip compared across the whole picture. In a list, the row at the
/// point can be another one while the icon in it looks the same; its text is further away.
const STRIP_RADIUS: f64 = 12.0;
/// A colour channel further apart than this is a different pixel. Unchanged content is captured
/// alike, so this can stay low enough for grey text and dark themes.
const PIXEL_DIFFERS: u8 = 20;
/// Changed area, in square points, that makes the place different: less than one digit.
const PLACE_DIFFERS: f64 = 10.0;
/// The same for the strip, where a clock or a counter may tick far from the point.
const STRIP_DIFFERS: f64 = 60.0;
/// A change no wider than this is a blinking text caret.
const CARET_WIDTH: f64 = 3.0;

pub struct Picture {
    pub id: u64,
    pub region: Rect,
    pub max_width: u32,
    pixels: Pixels,
}

struct Pixels {
    width: usize,
    height: usize,
    channels: usize,
    data: Vec<u8>,
}

fn decode(image: &Image) -> Res<Pixels> {
    let unreadable = || err("failed", "the window's picture could not be read back");
    let mut decoder = jpeg_decoder::Decoder::new(&image.jpeg[..]);
    let data = decoder.decode().map_err(|_| unreadable())?;
    let (width, height) = (image.width as usize, image.height as usize);
    let channels = data.len() / (width * height).max(1);
    if channels == 0 || data.len() != width * height * channels {
        return Err(unreadable());
    }
    Ok(Pixels {
        width,
        height,
        channels,
        data,
    })
}

impl Picture {
    pub fn new(id: u64, region: Rect, max_width: u32, image: &Image) -> Res<Picture> {
        Ok(Picture {
            id,
            region,
            max_width,
            pixels: decode(image)?,
        })
    }

    /// Refuses unless `req` names this picture and every point still looks as it did in it.
    pub fn check(
        &self,
        platform: &MacPlatform,
        req: &Value,
        win: &WindowInfo,
        points: &[(f64, f64)],
    ) -> Res<()> {
        if req.get("picture").and_then(Value::as_u64) != Some(self.id) {
            return Err(no_picture());
        }
        let image = platform
            .capture(win, Some(self.region), self.max_width)
            .map_err(hush_err)?;
        let now = decode(&image)?;
        if (now.width, now.height, now.channels)
            != (self.pixels.width, self.pixels.height, self.pixels.channels)
        {
            return Err(changed());
        }
        for &(x, y) in points {
            let r = &self.region;
            if x < r.x || y < r.y || x >= r.x + r.w || y >= r.y + r.h {
                return Err(err(
                    "guard",
                    "a point is outside the picture; nothing was sent",
                ));
            }
            if self.differs_at(&now, x - r.x, y - r.y) {
                return Err(changed());
            }
        }
        Ok(())
    }

    /// `x`, `y` in points from the picture's corner.
    fn differs_at(&self, now: &Pixels, x: f64, y: f64) -> bool {
        let near = self.changed_area(now, (x - RADIUS, x + RADIUS), (y - RADIUS, y + RADIUS));
        let strip = self.changed_area(
            now,
            (0.0, self.region.w),
            (y - STRIP_RADIUS, y + STRIP_RADIUS),
        );
        near > PLACE_DIFFERS || strip > STRIP_DIFFERS
    }

    /// How much of a part of the picture changed, in square points; a lone caret counts as none.
    fn changed_area(&self, now: &Pixels, across: (f64, f64), down: (f64, f64)) -> f64 {
        let old = &self.pixels;
        let scale = old.width as f64 / self.region.w.max(1.0);
        let span = |(from, to): (f64, f64), size: usize| {
            let low = (from * scale).max(0.0) as usize;
            let high = ((to * scale).ceil().max(0.0) as usize).min(size);
            low..high
        };
        let mut changed = 0usize;
        let (mut left, mut right) = (usize::MAX, 0usize);
        for row in span(down, old.height) {
            for column in span(across, old.width) {
                let at = (row * old.width + column) * old.channels;
                let pixel = at..at + old.channels;
                let far = old.data[pixel.clone()]
                    .iter()
                    .zip(&now.data[pixel])
                    .any(|(a, b)| a.abs_diff(*b) > PIXEL_DIFFERS);
                if far {
                    changed += 1;
                    left = left.min(column);
                    right = right.max(column);
                }
            }
        }
        if changed == 0 || (right - left + 1) as f64 <= (CARET_WIDTH * scale).max(1.0) {
            return 0.0;
        }
        changed as f64 / (scale * scale)
    }
}

pub fn no_picture() -> Value {
    err(
        "guard",
        "a point needs the newest picture of this window; nothing was sent",
    )
}

fn changed() -> Value {
    err(
        "picture_changed",
        "the window looks different at that point than in the picture; nothing was sent",
    )
}
