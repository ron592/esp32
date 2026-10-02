// BLE contract v1 — keep in sync with app/src/protocol/constants.ts and docs/PROTOCOL.md.
#pragma once

#define PROTOCOL_VERSION 1
#define FIRMWARE_VERSION "1.0.0"

#define IRRIG_SERVICE_UUID "8f1d0001-7a4c-4e2b-9b6d-2c5a1e3f4a50"
// App -> controller frames (write with response).
#define IRRIG_RX_UUID "8f1d0002-7a4c-4e2b-9b6d-2c5a1e3f4a50"
// Controller -> app frames (notify).
#define IRRIG_TX_UUID "8f1d0003-7a4c-4e2b-9b6d-2c5a1e3f4a50"

// Frame: [message seq, chunk index, flags, payload...]
#define FRAME_HEADER_SIZE 3
#define FRAME_FLAG_LAST 0x01
#define MAX_MESSAGE_SIZE 4096
#define MAX_NOTIFY_FRAME 244

#define KEY_BYTES 32
#define NONCE_BYTES 16
#define MAX_OWNERS 4
#define MAX_NAME_BYTES 40

#define BLE_NAME_PREFIX "Irrig-"
