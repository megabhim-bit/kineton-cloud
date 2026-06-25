from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Depends
from fastapi.middleware.cors import CORSMiddleware
import json
import asyncio
import numpy as np
from typing import Dict, List, Optional
import redis
import os
import logging
from datetime import datetime
from prometheus_client import Counter, Histogram, generate_latest
from dotenv import load_dotenv

load_dotenv()

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)

# Redis connection
redis_client = redis.Redis(
    host=os.getenv('REDIS_HOST', 'redis-service'),
    port=6379,
    decode_responses=True,
    socket_connect_timeout=5,
    socket_timeout=5
)

# Metrics
tracking_metrics = Counter(
    'kineton_tracking_frames',
    'Number of tracking frames processed'
)
tracking_latency = Histogram(
    'kineton_tracking_latency_seconds',
    'Tracking processing latency'
)

# FastAPI app
app = FastAPI(title="Kineton Tracking Processor", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

class PoseInterpolator:
    """Smooth camera motion between tracking frames"""
    
    def __init__(self, window_size: int = 5):
        self.buffer = []
        self.window_size = window_size
        self.last_pose = None
    
    def smooth(self, new_pose: Dict) -> Dict:
        """Apply smoothing to pose data"""
        self.buffer.append(new_pose)
        if len(self.buffer) > self.window_size:
            self.buffer.pop(0)
        
        if len(self.buffer) < 2:
            return new_pose
        
        # Weighted moving average (latest frame gets more weight)
        weights = np.linspace(0.5, 1.0, len(self.buffer))
        weights = weights / weights.sum()
        
        smoothed = {}
        for key in ['x', 'y', 'z', 'pan', 'tilt', 'roll']:
            values = [p.get(key, 0) for p in self.buffer]
            smoothed[key] = float(np.average(values, weights=weights))
        
        smoothed['timestamp'] = new_pose.get('timestamp', datetime.now().isoformat())
        self.last_pose = smoothed
        return smoothed
    
    def predict_next(self) -> Dict:
        """Predict next pose using linear extrapolation"""
        if len(self.buffer) < 3:
            return self.last_pose or {'x': 0, 'y': 0, 'z': 0, 'pan': 0, 'tilt': 0, 'roll': 0}
        
        prediction = {}
        for key in ['x', 'y', 'z', 'pan', 'tilt', 'roll']:
            values = [p.get(key, 0) for p in self.buffer[-3:]]
            prediction[key] = float(values[-1] + (values[-1] - values[-2]))
        
        return prediction

class TrackingSessionManager:
    """Manages active tracking sessions"""
    
    def __init__(self):
        self.active_sessions: Dict[str, Dict] = {}
        self.interpolators: Dict[str, PoseInterpolator] = {}
    
    def get_interpolator(self, session_id: str) -> PoseInterpolator:
        if session_id not in self.interpolators:
            self.interpolators[session_id] = PoseInterpolator()
        return self.interpolators[session_id]
    
    def get_renderer_endpoint(self, session_id: str) -> Optional[str]:
        """Get the renderer endpoint for a session from Redis"""
        endpoint = redis_client.get(f"session:{session_id}:renderer")
        return endpoint if endpoint else None
    
    def update_pose(self, session_id: str, pose: Dict):
        """Store latest pose in Redis"""
        redis_client.setex(
            f"session:{session_id}:current_pose",
            30,
            json.dumps(pose)
        )
    
    def get_latest_pose(self, session_id: str) -> Optional[Dict]:
        """Get latest pose from Redis"""
        data = redis_client.get(f"session:{session_id}:current_pose")
        if data:
            return json.loads(data)
        return None

session_manager = TrackingSessionManager()

@app.get("/health")
async def health_check():
    return {
        "status": "ok",
        "service": "tracking-processor",
        "timestamp": datetime.now().isoformat(),
        "active_sessions": len(session_manager.active_sessions)
    }

@app.websocket("/session/{session_id}")
async def tracking_websocket(websocket: WebSocket, session_id: str):
    await websocket.accept()
    interpolator = session_manager.get_interpolator(session_id)
    
    logger.info(f"WebSocket connection established for session {session_id}")
    
    try:
        while True:
            # Receive tracking data from client
            data = await websocket.receive_text()
            
            with tracking_latency.time():
                try:
                    tracking_data = json.loads(data)
                    
                    # Extract raw pose
                    raw_pose = {
                        'x': float(tracking_data.get('posX', 0)),
                        'y': float(tracking_data.get('posY', 0)),
                        'z': float(tracking_data.get('posZ', 0)),
                        'pan': float(tracking_data.get('pan', 0)),
                        'tilt': float(tracking_data.get('tilt', 0)),
                        'roll': float(tracking_data.get('roll', 0)),
                        'timestamp': tracking_data.get('timestamp', datetime.now().isoformat())
                    }
                    
                    # Smooth the pose
                    smoothed_pose = interpolator.smooth(raw_pose)
                    
                    # Store in Redis
                    session_manager.update_pose(session_id, smoothed_pose)
                    
                    # Send acknowledgment back to client
                    await websocket.send_json({
                        'type': 'pose_ack',
                        'session_id': session_id,
                        'pose': smoothed_pose,
                        'timestamp': datetime.now().isoformat()
                    })
                    
                    tracking_metrics.inc()
                    
                except json.JSONDecodeError as e:
                    logger.error(f"Invalid JSON: {e}")
                    await websocket.send_json({
                        'type': 'error',
                        'message': 'Invalid JSON payload'
                    })
                except Exception as e:
                    logger.error(f"Error processing tracking data: {e}")
                    await websocket.send_json({
                        'type': 'error',
                        'message': str(e)
                    })
                    
    except WebSocketDisconnect:
        logger.info(f"WebSocket disconnected for session {session_id}")
    except Exception as e:
        logger.error(f"Unexpected error in session {session_id}: {e}")
    finally:
        try:
            await websocket.close()
        except:
            pass

@app.get("/metrics")
async def metrics():
    return generate_latest()

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8081)
