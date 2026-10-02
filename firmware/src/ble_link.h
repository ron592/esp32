// BLE GATT link: advertising, one connection, and message framing/chunking.
// Complete request messages are queued for the main loop; nothing in the
// Bluetooth callbacks touches the irrigation logic directly.
#pragma once
#include <Arduino.h>
#include <NimBLEDevice.h>
#include <string>
#include "protocol_ids.h"

namespace irrig {

class BleLink : public NimBLEServerCallbacks, public NimBLECharacteristicCallbacks {
 public:
  void begin(const char* name);

  bool connected() const { return connected_; }
  uint16_t mtu() const { return mtu_; }

  /** Link events since the last call (consumed by the main loop). */
  bool takeConnectEvent();
  bool takeDisconnectEvent();

  /** Next complete request message, if any. */
  bool takeMessage(std::string& out);

  /** Sends one message, split into frames that fit the negotiated MTU. */
  bool send(const std::string& message);

  void disconnect();

 private:
  void onConnect(NimBLEServer* server, NimBLEConnInfo& info) override;
  void onDisconnect(NimBLEServer* server, NimBLEConnInfo& info, int reason) override;
  void onMTUChange(uint16_t mtu, NimBLEConnInfo& info) override;
  void onWrite(NimBLECharacteristic* characteristic, NimBLEConnInfo& info) override;
  void resetReassembly();

  static constexpr uint8_t QUEUE_SLOTS = 4;

  NimBLEServer* server_ = nullptr;
  NimBLECharacteristic* tx_ = nullptr;
  SemaphoreHandle_t lock_ = nullptr;

  volatile bool connected_ = false;
  volatile bool connectEvent_ = false;
  volatile bool disconnectEvent_ = false;
  volatile uint16_t mtu_ = 23;
  uint16_t connHandle_ = 0;
  uint8_t txSeq_ = 0;

  // Reassembly state (Bluetooth task only).
  std::string partial_;
  int16_t rxSeq_ = -1;
  uint8_t rxNextIndex_ = 0;

  // Completed messages (guarded by lock_).
  std::string queue_[QUEUE_SLOTS];
  uint8_t queueHead_ = 0;
  uint8_t queueCount_ = 0;
};

}  // namespace irrig
