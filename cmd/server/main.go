package main

import (
	"context"
	"io"
	"log"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"time"

	"GoServer/internal/cache"
	"GoServer/internal/database"
	"GoServer/internal/githubclient"
	"GoServer/internal/handler"
	"GoServer/internal/idempotency"
	"GoServer/internal/llmclient"
	"GoServer/internal/midware"
	"GoServer/internal/ratelimit"
	"GoServer/internal/response"
	"GoServer/internal/security"
	"GoServer/internal/service"

	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
)

func main() {
	// ========================================
	// 1. 初始化 MySQL 数据库
	// ========================================
	db, err := database.InitDB()
	if err != nil {
		log.Fatalf("初始化数据库失败: %v", err)
	}

	sqlDB, err := db.DB()
	if err != nil {
		log.Fatalf("获取数据库连接池失败: %v", err)
	}
	defer sqlDB.Close()
	if os.Getenv("DEBUG_POOL") != "" {
		// 1. 读取第一次快照
		previous := sqlDB.Stats()

		// 2. 创建退出信号
		stopStats := make(chan struct{})
		defer close(stopStats)

		// 3. 启动监控 goroutine
		go func() {
			ticker := time.NewTicker(5 * time.Second)
			defer ticker.Stop()

			for {
				select {
				case <-ticker.C:
					// 4. 读取当前快照
					current := sqlDB.Stats()

					// 5. 计算增量
					waitCountDelta :=
						current.WaitCount - previous.WaitCount

					waitDurationDelta :=
						current.WaitDuration - previous.WaitDuration

					var avgWait time.Duration

					if waitCountDelta > 0 {
						avgWait = waitDurationDelta /
							time.Duration(waitCountDelta)
					}

					// 6. 打印统计结果
					log.Printf(
						"DB Pool: Open=%d InUse=%d Idle=%d "+
							"WaitCount=%d Delta=%d "+
							"WaitDuration=%s Delta=%s AvgWait=%s",
						current.OpenConnections,
						current.InUse,
						current.Idle,
						current.WaitCount,
						waitCountDelta,
						current.WaitDuration,
						waitDurationDelta,
						avgWait,
					)

					// 7. 更新上一轮快照
					previous = current

				case <-stopStats:
					return
				}
			}
		}()
	}

	// ========================================
	// 初始化共享 Redis Client
	// ========================================
	redisAddr := os.Getenv("REDIS_ADDR")
	if redisAddr == "" {
		redisAddr = "127.0.0.1:6379"
	}

	redisClient := redis.NewClient(&redis.Options{
		Addr:                  redisAddr,
		Password:              os.Getenv("REDIS_PASSWORD"),
		DB:                    0,
		DialTimeout:           100 * time.Millisecond,
		ReadTimeout:           100 * time.Millisecond,
		WriteTimeout:          100 * time.Millisecond,
		MaxRetries:            -1,
		ContextTimeoutEnabled: true,
	})

	// main.go 统一负责关闭共享客户端。
	defer func() {
		if err := redisClient.Close(); err != nil {
			log.Printf("close Redis client: %v", err)
		}
	}()

	// 创建限流器。
	rateLimiter := ratelimit.NewRedisLimiter(redisClient)

	// 创建缓存组件，注入同一个 Redis Client。
	redisCache, cacheErr := cache.NewRedisCacheWithClient(
		redisClient,
		"go-server:v1",
		100*time.Millisecond,
		5*time.Minute,
	)

	if cacheErr != nil {
		log.Printf("Redis cache initialization failed: %v", cacheErr)
	} else {
		if err := redisCache.Ping(context.Background()); err != nil {
			log.Printf("Redis unavailable at startup: %v", err)
		} else {
			log.Printf("Redis connected at %s", redisAddr)
		}
	}

	// ========================================
	// 2. 初始化 JWTManager
	// ========================================
	jwtSecret := os.Getenv("JWT_SECRET")
	if jwtSecret == "" {
		log.Fatal("JWT_SECRET 环境变量未设置")
	}

	jwtManager, err := security.NewJWTManager(
		jwtSecret,
		time.Hour,
	)
	if err != nil {
		log.Fatalf("初始化 JWTManager 失败: %v", err)
	}

	// ========================================
	// 3. 初始化 Service 和 Handler
	// ========================================
	importGate, err := idempotency.NewRedisGate(
		redisClient,
		15*time.Second,
	)
	if err != nil {
		log.Fatalf("initialize import gate: %v", err)
	}

	importService := service.NewImportJobServiceWithGate(
		db,
		importGate,
	)

	importHandler := handler.NewImportHandler(importService)
	sourceService := service.NewSourceService(db)
	sourceHandler := handler.NewSourceHandler(sourceService)
	modelConfig, err := llmclient.LoadConfig()
	if err != nil {
		log.Fatalf("initialize AI configuration: %v", err)
	}
	var completer llmclient.Completer
	if modelConfig.Enabled() {
		client, err := llmclient.NewClient(modelConfig)
		if err != nil {
			log.Fatalf("initialize AI client: %v", err)
		}
		completer = client
	}
	askSvc := service.NewAskService(sourceService, completer)
	askHandler := handler.NewAskHandler(askSvc)

	authService := service.NewAuthService(db, jwtManager)
	authHandler := handler.NewAuthHandler(authService)

	projectService := service.NewProjectService(db)

	if redisCache != nil {
		projectService = service.NewProjectServiceWithCache(
			db,
			redisCache,
		)
	}
	projectHandler := handler.NewProjectHandler(projectService)

	conversationService := service.NewConversationService(db)
	conversationHandler := handler.NewConversationHandler(
		conversationService,
	)
	messageService := service.NewMessageService(db)
	messageHandler := handler.NewMessageHandler(
		messageService,
	)

	taskService := service.NewTaskService(db)
	taskHandler := handler.NewTaskHandler(taskService)

	evidenceService := service.NewEvidenceService(db)
	evidenceHandler := handler.NewEvidenceHandler(
		evidenceService,
	)

	githubClient := githubclient.NewClient()
	githubCache, err := cache.NewRedisCacheWithClient(redisClient, "go-server:v1", 100*time.Millisecond, githubclient.RepositoryCacheTTL)
	if err != nil {
		log.Print("GitHub cache initialization failed; using API directly")
	} else {
		githubClient = githubclient.NewClientWithCache(githubCache)
	}
	githubSvc := service.NewGitHubBindingService(
		db,
		githubClient,
	)

	githubHandler := handler.NewGitHubBindingHandler(
		githubSvc,
	)

	// ========================================
	// 4. 创建 Gin Engine
	// ========================================
	r := gin.New()
	// Keep percent-encoded slashes in a node ID inside one path segment.
	r.UseRawPath = true

	// 不信任任意代理，适用于当前本地开发环境
	if err := r.SetTrustedProxies(nil); err != nil {
		log.Fatalf("配置可信代理失败: %v", err)
	}

	// ========================================
	// 5. 注册全局 Middleware
	// ========================================
	r.Use(midware.RequestID())
	r.Use(handler.RequestLog(slog.New(slog.NewJSONHandler(os.Stderr, nil))))

	// Avoid dumping raw headers, URLs or panic values. RequestLog records 500.
	r.Use(gin.CustomRecoveryWithWriter(io.Discard, func(c *gin.Context, recovered any) {
		c.Abort()

		response.Error(
			c,
			http.StatusInternalServerError,
			response.ErrorCode,
			"internal server error",
		)
	}))

	ordinary := r.Group("", midware.Timeout(12*time.Second))

	// ========================================
	// 6. 注册公共路由
	// ========================================
	ordinary.GET("/healthz", handler.HandleHealthz)
	if err := mountWorkbench(ordinary, os.Getenv("WEB_DIST")); err != nil {
		log.Fatalf("initialize workbench: %v", err)
	}

	auth := ordinary.Group("/api/v1/auth")
	{
		auth.POST("/register", authHandler.Register)
		auth.POST("/login", authHandler.Login)
	}

	// 需要 JWT 才能访问的私有路由
	private := ordinary.Group("/api/v1")
	private.Use(midware.JWTAuth(jwtManager))
	{
		private.GET("/users/me", handler.HandleMe)
		private.POST(
			"/conversations",
			conversationHandler.CreateConversation,
		)
		// 新增
		private.GET(
			"/conversations/:id",
			conversationHandler.GetConversation,
		)
		private.POST(
			"/conversations/:id/messages",
			messageHandler.CreateMessage,
		)

		private.GET(
			"/conversations/:id/messages",
			messageHandler.ListMessages,
		)
		private.POST("/projects", projectHandler.CreateProject)
		private.GET("/projects/:id", projectHandler.GetProject)
		private.GET("/projects", projectHandler.ListProjects)
		private.GET(
			"/projects/:id/conversations",
			conversationHandler.ListProjectConversations,
		)
		// Task API
		private.GET("/tasks/:id/retrospective", taskHandler.Retrospective)
		private.POST(
			"/projects/:id/tasks",
			taskHandler.CreateTask,
		)

		private.GET(
			"/projects/:id/tasks",
			taskHandler.ListTasks,
		)

		private.PATCH(
			"/tasks/:id/status",
			taskHandler.ChangeStatus,
		)
		private.POST(
			"/tasks/:id/evidence",
			evidenceHandler.CreateEvidence,
		)

		private.POST(
			"/projects/:id/repositories",
			midware.RateLimit(
				rateLimiter,
				"repo_bind",
				10,
				time.Minute,
			),
			githubHandler.Bind,
		)
		private.POST(
			"/projects/:id/imports",
			importHandler.Create,
		)
		private.GET("/imports/:id", handler.GetImportJob(importService))
		sourceHandler.RegisterRoutes(private)
		askHandler.RegisterRoutes(private)
		if enabled("TRACE_ENABLED", true) {
			traceSvc := service.NewTraceService(db)
			traces := handler.NewTraceHandler(traceSvc)
			traces.RegisterRoutes(private)
			evidence := handler.NewTraceEvidenceHandler(service.NewTraceEvidenceService(traceSvc, askSvc))
			evidence.RegisterRoutes(private)
			streams := r.Group("/api/v1", midware.JWTAuth(jwtManager))
			evidence.RegisterStream(streams)
			if enabled("TRACE_STREAM_ENABLED", true) {
				traces.RegisterStream(streams)
			}
		}
	}
	// ========================================
	// 7. 启动 HTTP Server
	// ========================================
	addr := os.Getenv("SERVER_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	log.Printf("Go-Server starting on %s", addr)

	if err := r.Run(addr); err != nil {
		log.Fatalf("HTTP 服务启动失败: %v", err)
	}
}

func enabled(key string, fallback bool) bool {
	value, ok := os.LookupEnv(key)
	if !ok {
		return fallback
	}
	on, err := strconv.ParseBool(value)
	if err != nil {
		log.Fatalf("%s must be a boolean", key)
	}
	return on
}
