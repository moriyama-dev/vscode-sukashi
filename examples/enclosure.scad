// Example: a small enclosure with parts inside.
// Each part() call is one part in the viewer.

module part(name, col) {
  echo(str("@part|", name, "|", is_undef(col) ? "" : col));
  if (is_undef($only) || $only == name) {
    if (is_undef(col)) children(); else color(col) children();
  }
}

$fn = 48;
w = 70; d = 50; h = 28; wall = 2;

part("case", "SteelBlue")
  difference() {
    cube([w, d, h]);
    translate([wall, wall, wall]) cube([w - 2 * wall, d - 2 * wall, h]);
    translate([-1, d / 2 - 6, 8]) cube([wall + 2, 12, 7]); // connector opening
  }

part("lid", "Orange")
  translate([0, 0, h]) {
    difference() {
      cube([w, d, wall]);
      translate([w - 18, d / 2, -1]) cylinder(h = wall + 2, d = 9);
    }
    translate([wall + 0.3, wall + 0.3, -3])
      difference() {
        cube([w - 2 * wall - 0.6, d - 2 * wall - 0.6, 3]);
        translate([1.5, 1.5, -1]) cube([w - 2 * wall - 3.6, d - 2 * wall - 3.6, 5]);
      }
  }

for (i = [0 : 3])
  part(str("standoff", i + 1), "Silver")
    translate([wall + 6 + (i % 2) * 44, wall + 6 + floor(i / 2) * 34, wall])
      difference() {
        cylinder(h = 6, d = 6);
        cylinder(h = 7, d = 2.6);
      }

part("pcb", "SeaGreen")
  translate([wall + 2, wall + 2, wall + 6]) cube([52, 42, 1.6]);

part("battery", "DimGray")
  translate([wall + 12, wall + 10, wall + 7.6 + 5]) rotate([0, 90, 0]) cylinder(h = 34, d = 10);

part("button", "Tomato")
  translate([w - 18, d / 2, wall + 7.6]) {
    cylinder(h = h - wall - 7.6 + wall + 2, d = 8);
    cylinder(h = 3, d = 12);
  }
