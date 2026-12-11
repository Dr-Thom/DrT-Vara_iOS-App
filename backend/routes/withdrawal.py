from fastapi import APIRouter, HTTPException, Depends
from pydantic import BaseModel
from routes.auth import get_current_user
from motor.motor_asyncio import AsyncIOMotorClient
from bson import ObjectId
import os
import logging
from datetime import datetime, timedelta

from utils.trust import (
    trust_tier,
    withdrawal_delay_hours,
    withdrawal_limits_usd,
    TRUST_PER_SUCCESSFUL_WITHDRAWAL,
    clamp_trust,
)
from utils.push import send_to_user

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/withdrawal", tags=["withdrawal"])

# Get database connection
mongo_url = os.environ.get('MONGO_URL')
client = AsyncIOMotorClient(mongo_url)
db = client[os.environ.get('DB_NAME', 'vara_db')]

class WithdrawalRequest(BaseModel):
    amount: float
    method: str  # "gcash", "paypal", "bank"
    account_details: str
    request_id: str = ""
    expected_user_id: str

class WithdrawalResponse(BaseModel):
    success: bool
    message: str
    withdrawal_id: str
    amount: float
    status: str

@router.post("/request", response_model=WithdrawalResponse)
async def request_withdrawal(
    withdrawal: WithdrawalRequest,
    current_user: dict = Depends(get_current_user)
):
    """Request withdrawal. Trust tier determines delay + daily max."""
    try:
        import math
        from pymongo.write_concern import WriteConcern

        if (
            not math.isfinite(withdrawal.amount)
            or withdrawal.amount <= 0
            or round(withdrawal.amount, 2) != withdrawal.amount
        ):
            raise HTTPException(
                status_code=400,
                detail="Invalid withdrawal amount"
            )

        from uuid import UUID
        from pymongo.errors import DuplicateKeyError
        from pymongo.read_concern import ReadConcern

        try:
            key = UUID(withdrawal.request_id)
            if key.version != 4:
                raise ValueError()
        except (ValueError, TypeError, AttributeError):
            raise HTTPException(
                status_code=400,
                detail="Valid withdrawal request ID required"
            )

        request_key = str(key)
        owner = str(ObjectId(current_user["_id"]))
        if withdrawal.expected_user_id != owner:
            raise HTTPException(
                status_code=409,
                detail="Withdrawal account changed"
            )
        request_doc_id = "wd:" + owner + ":" + request_key

        def replay_response(record):
            if (
                record.get("user_id") != owner
                or record.get("amount") != withdrawal.amount
                or record.get("method") != withdrawal.method
                or record.get("account_details") != withdrawal.account_details
            ):
                raise HTTPException(
                    status_code=409,
                    detail="Withdrawal request ID conflict"
                )

            return WithdrawalResponse(
                success=True,
                message="Withdrawal request already received. Check history for status.",
                withdrawal_id=str(record["_id"]),
                amount=record["amount"],
                status=record["status"]
            )

        async def reserve(session):
            user_id = ObjectId(current_user['_id'])
            existing = await db.withdrawal_requests.find_one(
                {"_id": request_doc_id},
                session=session
            )
            if existing is not None:
                return replay_response(existing)
            user = await db.users.find_one({'_id': user_id}, session=session)
            if not user:
                raise HTTPException(status_code=404, detail='User not found')
            current_earnings = user.get('earnings', 0.0)
            trust = user.get('trust_score', 50)
            (min_w, max_daily) = withdrawal_limits_usd(trust)
            delay_hrs = withdrawal_delay_hours(trust)
            tier_label = trust_tier(trust)
            if withdrawal.amount < min_w:
                raise HTTPException(status_code=400, detail=f'Minimum withdrawal is ${min_w:.2f} USD')
            if withdrawal.amount > current_earnings:
                raise HTTPException(status_code=400, detail='Insufficient balance')
            since = datetime.utcnow() - timedelta(hours=24)
            pipeline = [{'$match': {'user_id': str(user_id), 'created_at': {'$gte': since}, 'status': {'$in': ['pending', 'approved', 'completed']}}}, {'$group': {'_id': None, 'total': {'$sum': '$amount'}}}]
            result = await db.withdrawal_requests.aggregate(pipeline, session=session).to_list(1)
            withdrawn_last_24h = result[0]['total'] if result else 0.0
            if withdrawn_last_24h + withdrawal.amount > max_daily:
                remaining = max(0, max_daily - withdrawn_last_24h)
                raise HTTPException(status_code=400, detail=f"Daily withdrawal limit reached. Your '{tier_label}' tier caps you at ${max_daily:.2f}/24h. You can withdraw ${remaining:.2f} more right now. Complete more tasks to grow your trust score.")
            now = datetime.utcnow()
            eta = now + timedelta(hours=delay_hrs) if delay_hrs > 0 else now
            status = 'pending' if delay_hrs > 0 else 'approved'
            withdrawal_doc = {'user_id': str(user_id), 'amount': withdrawal.amount, 'method': withdrawal.method, 'account_details': withdrawal.account_details, 'status': status, 'trust_tier_at_request': tier_label, 'delay_hours': delay_hrs, 'estimated_payout_at': eta, 'created_at': now, 'processed_at': now if status == 'approved' else None}
            withdrawal_doc["_id"] = request_doc_id
            withdrawal_doc["request_id"] = request_key
            withdrawal_doc["refund_trust_delta"] = clamp_trust(trust + TRUST_PER_SUCCESSFUL_WITHDRAWAL) - trust
            result = await db.withdrawal_requests.insert_one(withdrawal_doc, session=session)
            withdrawal_id = str(result.inserted_id)
            trust_gain = TRUST_PER_SUCCESSFUL_WITHDRAWAL
            new_trust = clamp_trust(trust + trust_gain)
            update_result = await db.users.update_one({'_id': user_id, 'earnings': {'$gte': withdrawal.amount}}, {'$inc': {'earnings': -withdrawal.amount, 'total_withdrawn': withdrawal.amount}, '$set': {'trust_score': new_trust}}, session=session)
            if update_result.matched_count != 1:
                raise HTTPException(status_code=400, detail='Insufficient balance')
            return (withdrawal_id, user_id, user, trust, new_trust, eta, status, delay_hrs, tier_label)

        try:
            async with await client.start_session() as session:
                outcome = await session.with_transaction(reserve, write_concern=WriteConcern('majority'))

        except DuplicateKeyError:
            existing = await db.withdrawal_requests.with_options(
                read_concern=ReadConcern("majority")
            ).find_one({"_id": request_doc_id})

            if existing is None:
                raise HTTPException(
                    status_code=503,
                    detail="Retry using the same withdrawal request ID"
                )

            return replay_response(existing)

        if isinstance(outcome, WithdrawalResponse):
            return outcome

        (withdrawal_id, user_id, user, trust, new_trust, eta, status, delay_hrs, tier_label) = outcome

        logger.info(
            f"User {user['email']} withdrew ${withdrawal.amount} via {withdrawal.method} "
            f"(trust={trust}→{new_trust}, status={status}, ETA={eta.isoformat()})"
        )

        if delay_hrs == 0:
            message = f"Withdrawal approved! ${withdrawal.amount:.2f} processing now."
        else:
            message = (
                f"Withdrawal request received. Your '{tier_label}' trust tier has a "
                f"{delay_hrs}h hold — payout by {eta.strftime('%b %d, %I:%M %p UTC')}."
            )

        # Push notification (best-effort)
        try:
            if delay_hrs == 0:
                await send_to_user(
                    db,
                    str(user_id),
                    title="✅ Withdrawal approved!",
                    body=f"${withdrawal.amount:.2f} is on the way to your {withdrawal.method.upper()}.",
                    data={"type": "withdrawal_approved", "amount": withdrawal.amount, "deepLink": "vara://withdrawal"},
                )
            else:
                await send_to_user(
                    db,
                    str(user_id),
                    title="📨 Withdrawal request received",
                    body=f"${withdrawal.amount:.2f} will arrive by {eta.strftime('%b %d, %I:%M %p UTC')}.",
                    data={"type": "withdrawal_pending", "amount": withdrawal.amount, "deepLink": "vara://withdrawal"},
                )
        except Exception as e:
            logger.error(f"Withdrawal push notification failed (non-fatal): {e}")

        return WithdrawalResponse(
            success=True,
            message=message,
            withdrawal_id=withdrawal_id,
            amount=withdrawal.amount,
            status=status,
        )

    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Withdrawal error: {str(e)}")
        raise HTTPException(status_code=500, detail="Withdrawal request failed")

@router.get("/history")
async def get_withdrawal_history(current_user: dict = Depends(get_current_user)):
    """Get withdrawal history for user"""
    try:
        withdrawals = await db.withdrawal_requests.find({
            "user_id": current_user["_id"]
        }).sort("created_at", -1).to_list(100)
        
        for w in withdrawals:
            w["_id"] = str(w["_id"])
        
        return withdrawals
        
    except Exception as e:
        logger.error(f"Error fetching withdrawal history: {str(e)}")
        raise HTTPException(status_code=500, detail="Failed to fetch withdrawal history")


async def refund_confirmed_unpaid_withdrawal(
    withdrawal_id, *, confirmed_unpaid=False
):
    from math import isfinite

    if confirmed_unpaid is not True:
        raise ValueError("Unpaid status must be confirmed")

    async def refund(session):
        record = await db.withdrawal_requests.find_one(
            {"_id": withdrawal_id},
            session=session
        )

        if not record:
            raise ValueError("Withdrawal not found")

        if (
            record.get("status") == "rejected"
            and record.get("refunded_at")
        ):
            return {"refunded": True, "duplicate": True}

        if record.get("status") != "pending":
            raise ValueError("Withdrawal not eligible")

        amount = record["amount"]
        delta = record.get("refund_trust_delta")

        if (
            not isfinite(amount)
            or amount <= 0
            or round(amount, 2) != amount
            or delta is None
            or not isfinite(delta)
            or delta < 0
        ):
            raise ValueError("Manual reconciliation required")

        owner = ObjectId(record["user_id"])

        user = await db.users.find_one(
            {"_id": owner},
            session=session
        )

        if not user:
            raise ValueError("User not found")

        result = await db.withdrawal_requests.update_one(
            {
                "_id": withdrawal_id,
                "status": "pending",
                "refunded_at": {"$exists": False}
            },
            {
                "$set": {
                    "status": "rejected",
                    "refunded_at": datetime.utcnow()
                }
            },
            session=session
        )

        if result.modified_count != 1:
            raise ValueError("Refund conflict")

        result = await db.users.update_one(
            {
                "_id": owner,
                "total_withdrawn": {"$gte": amount}
            },
            {
                "$inc": {
                    "earnings": amount,
                    "total_withdrawn": -amount
                },
                "$set": {
                    "trust_score": clamp_trust(
                        user.get("trust_score", 50) - delta
                    )
                }
            },
            session=session
        )

        if result.matched_count != 1:
            raise ValueError("Balance reconciliation required")

        return {"refunded": True, "duplicate": False}

    async with await client.start_session() as session:
        return await session.with_transaction(
            refund,
            write_concern=WriteConcern("majority")
        )
