#include "ble_link.h"

#include "config.h"

namespace irrig {

void BleLink::begin(const char* name) {
  lock_ = xSemaphoreCreateMutex();

  NimBLEDevice::init(name);
  // Ask for a large MTU; the phone decides what is actually used.
  NimBLEDevice::setMTU(517);
#if BLE_REQUIRE_ENCRYPTION
  NimBLEDevice::setSecurityAuth(true, true, true);
  NimBLEDevice::setSecurityPasskey(BLE_PASSKEY);
  NimBLEDevice::setSecurityIOCap(BLE_HS_IO_DISPLAY_ONLY);
  const uint32_t rxProperties = NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_ENC | NIMBLE_PROPERTY::WRITE_AUTHEN;
#else
  const uint32_t rxProperties = NIMBLE_PROPERTY::WRITE;
#endif

  server_ = NimBLEDevice::createServer();
  server_->setCallbacks(this, false);
  server_->advertiseOnDisconnect(true);

  NimBLEService* service = server_->createService(IRRIG_SERVICE_UUID);
  NimBLECharacteristic* rx = service->createCharacteristic(IRRIG_RX_UUID, rxProperties);
  rx->setCallbacks(this);
  tx_ = service->createCharacteristic(IRRIG_TX_UUID, NIMBLE_PROPERTY::NOTIFY);
  server_->start();

  // The service UUID goes in the advertisement (the app filters on it); the
  // name goes in the scan response.
  NimBLEAdvertising* advertising = NimBLEDevice::getAdvertising();
  advertising->addServiceUUID(IRRIG_SERVICE_UUID);
  advertising->enableScanResponse(true);
  advertising->setName(name);
  advertising->start();
}

void BleLink::onConnect(NimBLEServer* server, NimBLEConnInfo& info) {
  connHandle_ = info.getConnHandle();
  mtu_ = server->getPeerMTU(connHandle_);
  resetReassembly();
  connected_ = true;
  connectEvent_ = true;
}

void BleLink::onDisconnect(NimBLEServer*, NimBLEConnInfo&, int) {
  connected_ = false;
  disconnectEvent_ = true;
  resetReassembly();
  xSemaphoreTake(lock_, portMAX_DELAY);
  queueCount_ = 0;
  xSemaphoreGive(lock_);
}

void BleLink::onMTUChange(uint16_t mtu, NimBLEConnInfo&) { mtu_ = mtu; }

void BleLink::resetReassembly() {
  partial_.clear();
  rxSeq_ = -1;
  rxNextIndex_ = 0;
}

void BleLink::onWrite(NimBLECharacteristic* characteristic, NimBLEConnInfo&) {
  const NimBLEAttValue value = characteristic->getValue();
  const uint8_t* frame = value.data();
  const size_t length = value.size();
  if (length < FRAME_HEADER_SIZE) {
    resetReassembly();
    return;
  }
  const uint8_t seq = frame[0];
  const uint8_t index = frame[1];
  const bool last = (frame[2] & FRAME_FLAG_LAST) != 0;
  if (index == 0) {
    // A first frame always starts a new message.
    partial_.clear();
    rxSeq_ = seq;
    rxNextIndex_ = 0;
  } else if (rxSeq_ != seq || index != rxNextIndex_) {
    resetReassembly();
    return;
  }
  if (partial_.size() + (length - FRAME_HEADER_SIZE) > MAX_MESSAGE_SIZE) {
    resetReassembly();
    return;
  }
  partial_.append((const char*)frame + FRAME_HEADER_SIZE, length - FRAME_HEADER_SIZE);
  rxNextIndex_ = index + 1;
  if (!last) return;

  xSemaphoreTake(lock_, portMAX_DELAY);
  if (queueCount_ < QUEUE_SLOTS) {
    queue_[(queueHead_ + queueCount_) % QUEUE_SLOTS] = partial_;
    queueCount_++;
  }
  // A full queue drops the message; the app times out and re-reads state.
  xSemaphoreGive(lock_);
  resetReassembly();
}

bool BleLink::takeConnectEvent() {
  if (!connectEvent_) return false;
  connectEvent_ = false;
  return true;
}

bool BleLink::takeDisconnectEvent() {
  if (!disconnectEvent_) return false;
  disconnectEvent_ = false;
  return true;
}

bool BleLink::takeMessage(std::string& out) {
  bool found = false;
  xSemaphoreTake(lock_, portMAX_DELAY);
  if (queueCount_ > 0) {
    out.swap(queue_[queueHead_]);
    queue_[queueHead_].clear();
    queueHead_ = (queueHead_ + 1) % QUEUE_SLOTS;
    queueCount_--;
    found = true;
  }
  xSemaphoreGive(lock_);
  return found;
}

bool BleLink::send(const std::string& message) {
  if (!connected_ || message.size() > MAX_MESSAGE_SIZE) return false;
  uint16_t frameSize = mtu_ > 3 ? mtu_ - 3 : 20;
  if (frameSize > MAX_NOTIFY_FRAME) frameSize = MAX_NOTIFY_FRAME;
  const size_t room = frameSize - FRAME_HEADER_SIZE;
  const size_t total = message.size();
  const size_t count = total == 0 ? 1 : (total + room - 1) / room;
  if (count > 256) return false;
  const uint8_t seq = txSeq_++;
  uint8_t frame[MAX_NOTIFY_FRAME];
  for (size_t i = 0; i < count; i++) {
    const size_t offset = i * room;
    const size_t part = min(room, total - offset);
    frame[0] = seq;
    frame[1] = (uint8_t)i;
    frame[2] = (i == count - 1) ? FRAME_FLAG_LAST : 0;
    memcpy(frame + FRAME_HEADER_SIZE, message.data() + offset, part);
    // The stack can run out of buffers when frames are queued faster than the
    // radio sends them; wait briefly and try again.
    bool sent = false;
    for (uint8_t attempt = 0; attempt < 50 && connected_; attempt++) {
      if (tx_->notify(frame, FRAME_HEADER_SIZE + part, connHandle_)) {
        sent = true;
        break;
      }
      delay(10);
    }
    if (!sent) return false;
  }
  return true;
}

void BleLink::disconnect() {
  if (connected_) server_->disconnect(connHandle_);
}

}  // namespace irrig
