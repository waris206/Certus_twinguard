// Certus sensor board (ESP32): the lab wiring's readings, every 2 s, sealed with Ascon-AEAD128
// (NIST SP 800-232) so that the USB link and the bridge host only carry ciphertext. The digital twin
// holds the same key, verifies the tag and checks that the counters only increase (replay).
//
// One line per reading over USB serial (115200 baud):
//   ASCON1 <board> <boot> <ctr> <hex(ciphertext || 16-byte tag)>
//     board  8 ASCII characters (BOARD_ID)       boot  8 hex digits, +1 at every power-up (stored in flash)
//     ctr    8 hex digits, +1 per line from 0 after each boot
//   nonce (16 bytes) = board || boot (big-endian, 4 bytes) || ctr (big-endian, 4 bytes): never repeats
//   associated data  = the four header fields as sent ("ASCON1 <board> <boot> <ctr>")
//   plaintext        = the reading line the bridge has always parsed:
//                      LED:1 Light:3514 Door:1 Flame:0 Gas:1 PIR:1 T:20.0C H:64%
// Lines starting with '#' are diagnostics and are not forwarded: the official test vectors checked at
// boot, a timing run at boot, and the encryption time of each line (microseconds).
//
// Pins: the lab wiring (LED/button sketch tested on this board).
// Key: ascon_key.h, written by `bash run.sh firmware <port>` from SENSOR_ASCON_KEY in infra/.env.

#include <DHT.h>
#include <Preferences.h>
#include <esp_timer.h>
#include "ascon_key.h"   // ASCON_KEY[16], BOARD_ID (8 characters); git-ignored

extern "C" {
#include "src/ascon/api.h"
int crypto_aead_encrypt(unsigned char* c, unsigned long long* clen, const unsigned char* m,
                        unsigned long long mlen, const unsigned char* ad, unsigned long long adlen,
                        const unsigned char* nsec, const unsigned char* npub, const unsigned char* k);
int crypto_aead_decrypt(unsigned char* m, unsigned long long* mlen, unsigned char* nsec,
                        const unsigned char* c, unsigned long long clen, const unsigned char* ad,
                        unsigned long long adlen, const unsigned char* npub, const unsigned char* k);
}

const byte LED_RED = 17, LED_GREEN = 16, BUTTON = 15, LDR = 32, DOOR = 5, FLAME = 18, DHT_PIN = 23,
           PIR = 12, GAS = 14;
const unsigned long PERIOD_MS = 2000;

DHT dht(DHT_PIN, DHT11);
volatile bool ledGreen = true;     // toggled by the button, as in the lab sketch
uint32_t bootCount = 0, ctr = 0;

void IRAM_ATTR onButton() { ledGreen = !digitalRead(LED_GREEN); }

static void toHex(const unsigned char* b, size_t n, char* out) {
  static const char* d = "0123456789abcdef";
  for (size_t i = 0; i < n; i++) { out[2 * i] = d[b[i] >> 4]; out[2 * i + 1] = d[b[i] & 15]; }
  out[2 * n] = 0;
}

static void putBE32(unsigned char* p, uint32_t v) { p[0] = v >> 24; p[1] = v >> 16; p[2] = v >> 8; p[3] = v; }

// Three official test vectors (ascon-c LWC_AEAD_KAT_128_128.txt: Count 1, 545, 1089). Key 00..0F,
// nonce 10..1F, plaintext 20.., associated data 30.., of the lengths below.
static int katCheck() {
  struct { size_t pt, ad; const char* ct; } v[] = {
    {0, 0, "4f9c278211bec9316bf68f46ee8b2ec6"},
    {16, 16, "6373ebb28be97c9bac090cf399c13ef13abfc0d209e8f4844c90814d13f32c59"},
    {32, 32, "cb34d04660a66dbfbe9c856601f5b8aa51a499b55ac8f7fbefbc331a613ee9cdfd191750a47f211c0a15ed28173d7caa"}};
  unsigned char k[16], n[16], m[32], a[32], c[48], back[32];
  for (int i = 0; i < 16; i++) { k[i] = i; n[i] = 0x10 + i; }
  for (int i = 0; i < 32; i++) { m[i] = 0x20 + i; a[i] = 0x30 + i; }
  int ok = 0;
  for (auto& t : v) {
    unsigned long long clen, mlen;
    char hex[97];
    crypto_aead_encrypt(c, &clen, m, t.pt, a, t.ad, NULL, n, k);
    toHex(c, clen, hex);
    bool good = strcmp(hex, t.ct) == 0 &&
                crypto_aead_decrypt(back, &mlen, NULL, c, clen, a, t.ad, n, k) == 0 && mlen == t.pt;
    c[clen - 1] ^= 1;                                   // a changed tag must be rejected
    good = good && crypto_aead_decrypt(back, &mlen, NULL, c, clen, a, t.ad, n, k) != 0;
    ok += good;
  }
  return ok;
}

// Encrypting and decrypting a typical line (60-byte plaintext, 30-byte header) many times.
static void timingRun() {
  unsigned char m[60], a[30], c[76], back[60], n[16];
  memset(m, 'x', sizeof m); memset(a, 'h', sizeof a); memset(n, 7, sizeof n);
  unsigned long long clen, mlen;
  const int N = 1000;
  int64_t t0 = esp_timer_get_time();
  for (int i = 0; i < N; i++) { n[15] = i; crypto_aead_encrypt(c, &clen, m, sizeof m, a, sizeof a, NULL, n, ASCON_KEY); }
  int64_t t1 = esp_timer_get_time();
  for (int i = 0; i < N; i++) crypto_aead_decrypt(back, &mlen, NULL, c, clen, a, sizeof a, n, ASCON_KEY);
  int64_t t2 = esp_timer_get_time();
  Serial.printf("# bench n=%d pt=60 ad=30 enc_us=%.2f dec_us=%.2f enc_bytes_per_s=%.0f cpu_mhz=%u\n", N,
                (t1 - t0) / (double)N, (t2 - t1) / (double)N, 60.0 * N * 1e6 / (double)(t1 - t0),
                getCpuFrequencyMhz());
}

void setup() {
  Serial.begin(115200);
  pinMode(LED_RED, OUTPUT); pinMode(LED_GREEN, OUTPUT); pinMode(LDR, INPUT); pinMode(DOOR, INPUT_PULLUP);
  pinMode(BUTTON, INPUT_PULLUP); pinMode(FLAME, INPUT); pinMode(PIR, INPUT); pinMode(GAS, INPUT);
  attachInterrupt(digitalPinToInterrupt(BUTTON), onButton, RISING);
  digitalWrite(LED_RED, HIGH);
  dht.begin();

  Preferences prefs;                                   // the boot counter keeps every nonce unique
  prefs.begin("certus", false);
  bootCount = prefs.getUInt("boot", 0) + 1;
  prefs.putUInt("boot", bootCount);
  prefs.end();

  delay(1500);
  Serial.printf("# certus ascon sensors, board %s, boot %u\n", BOARD_ID, bootCount);
  Serial.printf("# kat %d/3 ok (Ascon-AEAD128, NIST SP 800-232 test vectors)\n", katCheck());
  timingRun();
}

void loop() {
  digitalWrite(LED_GREEN, ledGreen ? HIGH : LOW);
  int light = analogRead(LDR);
  int door = digitalRead(DOOR);
  int flame = !digitalRead(FLAME);                     // the module reads 0 when it sees a flame
  int gas = !digitalRead(GAS);                         // likewise
  int pir = digitalRead(PIR);
  float t = dht.readTemperature(), h = dht.readHumidity();

  char pt[96];
  int ptlen = snprintf(pt, sizeof pt, "LED:%d Light:%d Door:%d Flame:%d Gas:%d PIR:%d T:%.1fC H:%.0f%%",
                       ledGreen ? 1 : 0, light, door, flame, gas, pir, t, h);
  char header[40];
  int hlen = snprintf(header, sizeof header, "ASCON1 %.8s %08x %08x", BOARD_ID, bootCount, ctr);
  unsigned char nonce[16], ct[96 + CRYPTO_ABYTES];
  memcpy(nonce, BOARD_ID, 8); putBE32(nonce + 8, bootCount); putBE32(nonce + 12, ctr);
  unsigned long long clen;
  int64_t t0 = esp_timer_get_time();
  crypto_aead_encrypt(ct, &clen, (const unsigned char*)pt, ptlen, (const unsigned char*)header, hlen,
                      NULL, nonce, ASCON_KEY);
  int64_t t1 = esp_timer_get_time();
  char hex[2 * sizeof ct + 1];
  toHex(ct, clen, hex);
  Serial.printf("%s %s\n", header, hex);
  Serial.printf("# enc_us=%lld pt=%d\n", (long long)(t1 - t0), ptlen);
  ctr++;
  delay(PERIOD_MS);
}
