from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
import json
import asyncio
import redis
import os
import logging
from datetime import datetime
from dotenv import load_dotenv

load_dotenv()

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

redis_client = redis.Redis(
    host=os.getenv('REDIS_HOST', 'redis-service'),
    port=6379,
    decode_responses=True
)

app = FastAPI(title="Kineton Composer", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.get("/health")
async def health_check():
    return {
        "status": "ok",
        "service": "composer",
        "timestamp": datetime.now().isoformat()
    }

@app.websocket("/session/{session_id}")
async def composer_websocket(websocket: WebSocket, session_id: str):
    await websocket.accept()
    logger.info(f"Composer connected for session {session_id}")
    
    # Register this composer instance in Redis
    redis_client.setex(f"session:{session_id}:renderer", 60, f"composer-service:{os.getenv('PORT', '8082')}")
    
    try:
        while True:
            # In a real scenario, this would receive video frames and the latest pose
            # and composite them. Here we'll simulate by fetching the pose from Redis.
            pose_data = redis_client.get(f"session:{session_id}:current_pose")
            
            if pose_data:
                pose = json.loads(pose_data)
                # Simulate rendering/composition
                await websocket.send_json({
                    'type': 'composition_update',
                    'session_id': session_id,
                    'pose': pose,
                    'status': 'rendering',
                    'timestamp': datetime.now().isoformat()
                })
            
            await asyncio.sleep(1/30) # 30 FPS
            
    except WebSocketDisconnect:
        logger.info(f"Composer disconnected for session {session_id}")
    finally:
        redis_client.delete(f"session:{session_id}:renderer")

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8082)
