"""Fit the ground approach policy using discounted value iteration.
No Minecraft client, save file, recordings or layout inputs. Python, NumPy and SciPy only.
"""
import argparse
import hashlib
import math
from bisect import bisect_left
from itertools import product
from pathlib import Path
import numpy as np
from scipy.sparse import csr_matrix

# Distance to the goal centre, projected speed in blocks/tick and angle
# after this tick's camera turn. Reflect both sides into positive angles.
DISTANCE = tuple(i/20 for i in range(33))+(1.8,2.,2.25,2.5,3.,4.,6.,10.,14.)
SPEED = tuple(i/40 for i in range(-4,15))
ANGLE = tuple(range(0,101,10))
ACTIONS = ((0.,0.),(.098,0.),(.1274,0.),(.098,45.),(.098,90.))
STATES = tuple(product(DISTANCE,SPEED,ANGLE))
DYNAMICS = ((.546,1.),(.53,.90),(.56,1.10))


def interpolate(axis, value):
    index=bisect_left(axis,value)
    if index==0:
        return ((0,1.),)
    if index==len(axis):
        return ((index-1,1.),)
    right=(value-axis[index-1])/(axis[index]-axis[index-1])
    return ((index-1,1-right),(index,right))


def transition(distance, speed, angle, action, friction, scale, cost):
    thrust,heading=ACTIONS[action]
    direction=math.radians(angle-heading)
    forward=speed*friction+thrust*scale*math.cos(direction)
    lateral=thrust*scale*math.sin(direction)
    remaining=distance-forward
    radius=math.hypot(remaining,lateral)
    drift=math.atan2(lateral,max(.0001,remaining))
    approach=forward*math.cos(drift)-lateral*math.sin(drift)
    # Stopping margin uses an infinite geometric coast on each axis.
    miss=math.hypot(remaining-forward*friction/(1-friction),lateral/(1-friction))
    if remaining<0:
        return -10.,()
    # A large torso/velocity mismatch is expensive. It can still be worth
    # a few sideways steps while turning the head around a corner.
    reward=-1.-(.0,.045,.025,.062,.18)[action]-cost*(lateral/.085)**2
    if action==2 and angle>24:
        reward-=4.
    if action==2 and distance<1.75:
        reward-=.33
    if radius<.42 and miss<.35:
        return reward+9.-2.7*miss-.5*(action!=0),()
    # The compact training simulator advances the heading only in aggregate.
    # The production controller supplies the actual heading again next tick.
    previous=angle+math.degrees(drift)
    residual=max(0.,abs(previous)-min(13.25,.50*abs(previous)))
    neighbors=[]
    for (i,wi),(j,wj),(k,wk) in product(interpolate(DISTANCE,radius),
                                        interpolate(SPEED,approach),
                                        interpolate(ANGLE,residual)):
        weight=wi*wj*wk
        if weight>1e-9:
            neighbors.append(((i*len(SPEED)+j)*len(ANGLE)+k,weight))
    return reward,neighbors


def train(cost=1.1):
    rewards,indices,weights,offsets=[],[],[],[0]
    for state in STATES:
        for act in range(len(ACTIONS)):
            value=0.
            for dynamics in DYNAMICS:
                score,branch=transition(*state,act,*dynamics,cost)
                value+=score/len(DYNAMICS)
                for index,weight in branch:
                    weights.append(weight/len(DYNAMICS))
                    indices.append(index)
            offsets.append(len(indices))
            rewards.append(value)
    count=len(STATES)
    probabilities=csr_matrix((weights,indices,offsets),shape=(len(rewards),count))
    rewards=np.array(rewards)
    values=np.zeros(count)
    for epoch in range(420):
        q=(rewards+.988*(probabilities@values)).reshape(count,len(ACTIONS))
        best=q.max(axis=1)
        delta=abs(best-values).max()
        values=best
        if delta<1e-8:
            break
    else:
        raise ValueError("Unconverged state values")
    policy=q.argmax(axis=1)
    print("Epochs",epoch+1,"residual",float(delta),"counts",np.bincount(policy))
    return bytes(int(48+a) for a in policy)


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out",type=Path)
    parser.add_argument("--cost",type=float,default=1.1)
    options=parser.parse_args()
    data=train(options.cost)
    options.out.write_bytes(data)
    print(len(data),hashlib.sha256(data).hexdigest())
