package model

import (
	"time"

	"GoServer/internal/trace"
)

// TraceSession is the persisted session header. The graph is rebuilt from events.
type TraceSession struct {
	ID          string `gorm:"primaryKey"`
	ProjectID   uint64
	UserID      uint64
	TaskID      *uint64
	ImportJobID *uint64
	RevisionSHA *string `gorm:"column:revision_sha"`
	Title       string
	Agent       string
	Status      trace.SessionStatus
	LastSeq     uint64
	StartedAt   time.Time
	UpdatedAt   time.Time `gorm:"autoUpdateTime:false"`
	EndedAt     *time.Time
}

func (TraceSession) TableName() string { return "trace_sessions" }

// TraceEvent keeps the server-assigned sequence and time outside the Agent payload.
type TraceEvent struct {
	SessionID   string `gorm:"primaryKey"`
	Seq         uint64 `gorm:"primaryKey;autoIncrement:false"`
	OperationID trace.OperationID
	Version     int `gorm:"column:v"`
	Type        trace.EventType
	Payload     string    `gorm:"type:json"`
	CreatedAt   time.Time `gorm:"autoCreateTime:false"`
}

func (TraceEvent) TableName() string { return "trace_events" }
