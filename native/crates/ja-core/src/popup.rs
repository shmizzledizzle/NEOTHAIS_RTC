//! Where the suggestion popup goes: below the text being typed if it fits, above if not.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl Rect {
    pub fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Rect { x, y, w, h }
    }
    fn bottom(&self) -> i32 {
        self.y + self.h
    }
    fn right(&self) -> i32 {
        self.x + self.w
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Below,
    Above,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Placement {
    pub x: i32,
    pub y: i32,
    pub side: Side,
}

/// Place a `w`×`h` popup against `caret` inside `work_area`, leaving `gap` pixels clear.
///
/// Below is preferred. If below does not fit but above does, it flips above. If neither
/// fits, it takes whichever side has more room and is clamped into the work area. It is
/// always shifted horizontally to stay on screen.
pub fn place_popup(caret: Rect, w: i32, h: i32, work_area: Rect, gap: i32) -> Placement {
    let below_room = work_area.bottom() - (caret.bottom() + gap);
    let above_room = (caret.y - gap) - work_area.y;

    let side = if h <= below_room || (h > above_room && below_room >= above_room) { Side::Below } else { Side::Above };
    let y = match side {
        Side::Below => caret.bottom() + gap,
        Side::Above => caret.y - gap - h,
    };
    let y = y.clamp(work_area.y, (work_area.bottom() - h).max(work_area.y));

    let x = caret.x.min(work_area.right() - w).max(work_area.x);
    Placement { x, y, side }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: Rect = Rect { x: 0, y: 0, w: 1920, h: 1080 };

    #[test]
    fn below_when_room() {
        let p = place_popup(Rect::new(100, 200, 2, 20), 300, 200, SCREEN, 4);
        assert_eq!(p, Placement { x: 100, y: 224, side: Side::Below });
    }

    #[test]
    fn flips_above_near_bottom() {
        let p = place_popup(Rect::new(100, 1000, 2, 20), 300, 200, SCREEN, 4);
        assert_eq!(p, Placement { x: 100, y: 796, side: Side::Above });
    }

    #[test]
    fn clamps_at_right_edge() {
        let p = place_popup(Rect::new(1850, 200, 2, 20), 300, 200, SCREEN, 4);
        assert_eq!(p.x, 1620);
    }

    #[test]
    fn neither_fits_takes_bigger_side_and_clamps() {
        let small = Rect::new(0, 0, 800, 300);
        let p = place_popup(Rect::new(10, 200, 2, 20), 300, 250, small, 4);
        assert_eq!(p.side, Side::Above);
        assert_eq!(p.y, 0);
    }

    #[test]
    fn respects_offset_work_area() {
        // Second monitor to the right, with a top panel.
        let area = Rect::new(1920, 40, 1920, 1040);
        let p = place_popup(Rect::new(1900, 50, 2, 20), 300, 100, area, 4);
        assert_eq!(p, Placement { x: 1920, y: 74, side: Side::Below });
    }
}
