#include <Arduino_LED_Matrix.h>
#include <Arduino_RouterBridge.h>

Arduino_LED_Matrix matrix;
uint8_t pixels[104] = {};
uint8_t depth = 1;
constexpr int rgbPins[2][3] = {
  {LED3_R, LED3_G, LED3_B},
  {LED4_R, LED4_G, LED4_B}
};

void selectDepth(uint8_t bits) {
  if (depth != bits) {
    matrix.setGrayscaleBits(bits);
    depth = bits;
  }
}

// Four 26-bit integers encode the 104 LEDs, row-major.
bool set_matrix(int a, int b, int c, int d) {
  selectDepth(1);
  const uint32_t words[] = {(uint32_t)a, (uint32_t)b, (uint32_t)c, (uint32_t)d};
  for (int i = 0; i < 104; i++) {
    pixels[i] = (words[i / 26] >> (i % 26)) & 1;
  }
  matrix.draw(pixels);
  return true;
}

bool set_matrix_shades(int phase) {
  if (phase < 0 || phase > 2) return false;
  const uint8_t grades[] = {3, 5, 7};
  selectDepth(3);
  for (int i = 0; i < 104; i++) {
    pixels[i] = grades[(i % 13 + i / 13 + phase) % 3];
  }
  matrix.draw(pixels);
  return true;
}

bool set_locate_brightness(int level) {
  if (level < 1 || level > 7) return false;
  selectDepth(3);
  for (auto& pixel : pixels) pixel = level;
  matrix.draw(pixels);
  return true;
}

bool set_matrix_level(int level, int a, int b, int c, int d) {
  if (level < 1 || level > 7) return false;
  selectDepth(3);
  const uint32_t words[] = {(uint32_t)a, (uint32_t)b, (uint32_t)c, (uint32_t)d};
  for (int i = 0; i < 104; i++) {
    pixels[i] = ((words[i / 26] >> (i % 26)) & 1) ? level : 0;
  }
  matrix.draw(pixels);
  return true;
}

bool set_matrix_dim(int a, int b, int c, int d) {
  return set_matrix_level(4, a, b, c, d);
}

bool set_aoi_rgb(int led, int color) {
  if (led < 3 || led > 4 || color < 0 || color > 3) return false;
  for (int channel = 0; channel < 3; channel++) {
    digitalWrite(rgbPins[led - 3][channel], color == channel + 1 ? LOW : HIGH);
  }
  return true;
}

void setup() {
  matrix.begin();
  matrix.setGrayscaleBits(1);
  matrix.draw(pixels);
  for (int led = 3; led <= 4; led++) {
    for (int channel = 0; channel < 3; channel++) pinMode(rgbPins[led - 3][channel], OUTPUT);
    set_aoi_rgb(led, 0);
  }
  Bridge.begin();
  Bridge.provide("set_matrix", set_matrix);
  Bridge.provide("set_matrix_shades", set_matrix_shades);
  Bridge.provide("set_locate_brightness", set_locate_brightness);
  Bridge.provide("set_matrix_dim", set_matrix_dim);
  Bridge.provide("set_matrix_level", set_matrix_level);
  Bridge.provide("set_aoi_rgb", set_aoi_rgb);
}
void loop() { delay(10); }
