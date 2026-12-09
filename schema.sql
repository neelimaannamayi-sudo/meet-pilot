-- MeetSpace pilot: database schema (MySQL 5.7+ / MariaDB 10.3+)
-- The app also creates these tables automatically on first start.
-- Import this file in phpMyAdmin only if your database user cannot CREATE tables.

CREATE TABLE IF NOT EXISTS rooms (
  room_code   VARCHAR(64)  NOT NULL PRIMARY KEY,
  provider    VARCHAR(16)  NOT NULL,          -- 'livekit' or 'zoom'
  blind       TINYINT(1)   NOT NULL DEFAULT 0,  -- 1 = provider hidden from participants
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS sessions (
  id           CHAR(36)     NOT NULL PRIMARY KEY,   -- random UUID, one per participant per call
  provider     VARCHAR(16)  NOT NULL,
  room_code    VARCHAR(64)  NOT NULL,
  user_name    VARCHAR(50)  NOT NULL,
  device       VARCHAR(255) NULL,
  network_type VARCHAR(16)  NULL,                   -- browser estimate: 4g, 3g, wifi-unknown...
  join_ms      INT          NULL,                   -- click "Join" to connected
  started_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ended_at     DATETIME     NULL,
  duration_s   INT          NULL,
  INDEX idx_sessions_provider (provider),
  INDEX idx_sessions_room (room_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS metrics (
  id             BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
  session_id     CHAR(36)     NOT NULL,
  ts             DATETIME     NOT NULL,
  rtt_ms         FLOAT        NULL,
  jitter_ms      FLOAT        NULL,
  video_loss_pct FLOAT        NULL,
  audio_loss_pct FLOAT        NULL,
  fps            FLOAT        NULL,
  width          INT          NULL,
  height         INT          NULL,
  freezes        INT          NULL,                 -- new video freezes in this sample window
  quality        VARCHAR(16)  NULL,                 -- provider's own network-quality label
  INDEX idx_metrics_session (session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS ratings (
  session_id   CHAR(36)     NOT NULL PRIMARY KEY,
  audio_score  TINYINT      NOT NULL,               -- 1 to 5
  video_score  TINYINT      NOT NULL,               -- 1 to 5
  overall      TINYINT      NOT NULL,               -- 1 to 5
  comment      VARCHAR(1000) NULL,
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
